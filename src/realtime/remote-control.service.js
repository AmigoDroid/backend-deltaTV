/** Central de comandos remotos. A fila e os ACKs ficam no PostgreSQL para sobreviver a reinícios.
 * Não altera as rotas REST nem a validação de licença dos aplicativos anteriores.
 * O controle é permitido somente ao proprietário da ativação; IDs não dão permissão.
 */
import { randomUUID } from 'node:crypto';
import { QueryTypes, Op } from 'sequelize';
import { sequelize } from '../db/sequelize.js';
import { Activation, DeviceSession } from '../db/models/index.js';
import { AppError, notFound } from '../shared/errors.js';
import { audit } from '../shared/audit.js';
import { checkActivation } from '../modules/access/access.service.js';
import { ownership, canRead } from '../modules/connection-audit/service.js';
import { broadcastDeviceHint, transportForActivation } from './device-channel.js';
import { liveForDevice } from './live-snapshot.js';
import { qualityForActivation } from '../modules/provider-monitor/quality.service.js';
import { commandPayload } from './remote-payload.js';
import { invalidateXtreamForActivation } from '../modules/xtream/xtream.client.js';
import { getSettings } from '../modules/clients/expiry-notice.service.js';
import { previewExpiryNotice } from '../modules/clients/expiry-notice.rules.js';

const read = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const commands = new Set(['refresh-catalog', 'switch-list', 'disconnect', 'sync-access', 'ping', 'diagnose', 'show-message', 'set-telemetry', 'failover', 'test-expiry-notice', 'clear-cache', 'reset-app']);
const v51Commands = new Set(['diagnose','show-message','set-telemetry','failover']);
const v55Commands = new Set(['test-expiry-notice']);
const v70Commands = new Set(['clear-cache', 'reset-app']);
const resultStatuses = new Set(['executed', 'failed', 'refused']);
const maxMinutes = 3;

export async function assertControlScope(activationId, partnerId = null) {
  const owner = await ownership(activationId);
  if (!owner || !canRead(owner, partnerId)) throw notFound('Ativação');
  return owner;
}

export async function accessibleLists(source, partnerId = null) {
  const entries = await read(`SELECT a.id, a.playlist_name AS name, a.status, a.partner_id,
      COALESCE(g.owner_partner_id,l.owner_partner_id) AS reseller_id
      FROM activations a
      LEFT JOIN licenses g ON g.id=a.granted_license_id
      LEFT JOIN licenses l ON l.id=a.license_id
      WHERE a.device_id=:deviceId AND a.status <> 'revoked'
      ORDER BY a.activated_at DESC LIMIT 30`, { deviceId: source.device_id });
  return entries.filter(x => !partnerId || x.partner_id === partnerId || x.reseller_id === partnerId)
    .map(x => ({ id: x.id, name: x.name || 'Lista', status: x.status }));
}


export async function queueRemoteCommand({ activationId, type, targetActivationId, note, telemetryIntervalSeconds, testDaysLeft, actor, partnerId = null }) {
  if (!commands.has(type)) throw new AppError(422, 'INVALID_COMMAND', 'Comando não reconhecido.');
  const source = await assertControlScope(activationId, partnerId);
  let payload = commandPayload(type,{note,telemetryIntervalSeconds});
  if (type === 'test-expiry-notice') {
    const days = testDaysLeft ?? 3;
    if (!Number.isInteger(days) || days < 0 || days > 30) throw new AppError(422, 'TEST_DAYS_INVALID', 'Escolha de 0 a 30 dias.');
    // A regra vem sempre da empresa que possui a ativação, nunca do navegador.
    payload = previewExpiryNotice(await getSettings(source.partner_id), days);
    if (!payload) throw new AppError(422, 'TEST_PREVIEW_INVALID', 'Configuração de mensagem inválida nesta empresa.');
  }
  if (v55Commands.has(type)) {
    const device = transportForActivation(activationId);
    if (device.connected && Number(device.build || 0) < 55)
      throw new AppError(409,'REQUIRES_BUILD_55','Atualize esta TV para a build 55 antes de testar o aviso.');
  }
  if (v70Commands.has(type)) {
    const device = transportForActivation(activationId);
    if (device.connected && Number(device.build || 0) < 70)
      throw new AppError(409,'REQUIRES_BUILD_70','Esta TV precisa atualizar o app (build 70 ou maior) para limpar o cache remotamente.');
  }
  // Catálogo e limpeza de cache: o servidor também esquece a cópia que guarda do provedor, senão a TV baixaria a mesma lista velha.
  if (type === 'refresh-catalog' || type === 'clear-cache') {
    const act = await Activation.findByPk(activationId);
    if (act) await invalidateXtreamForActivation(act);
  }
  if (v51Commands.has(type)) {
    const device = transportForActivation(activationId);
    if (device.connected && Number(device.build || 0) < 51)
      throw new AppError(409,'REQUIRES_BUILD_51','Esta TV precisa da build 51 para executar o novo comando.');
  }
  if (type === 'switch-list') {
    if (!targetActivationId) throw new AppError(422, 'TARGET_REQUIRED', 'Selecione a lista de destino.');
    const target = await assertControlScope(targetActivationId, partnerId);
    if (String(target.device_id) !== String(source.device_id)) throw new AppError(422, 'OTHER_DEVICE', 'A lista não pertence a esta TV.');
    const { decision } = await checkActivation(targetActivationId);
    if (!decision.allowed) throw new AppError(409, 'TARGET_NOT_AVAILABLE', 'A lista de destino está bloqueada, expirada ou indisponível.');
  }
  if (type === 'disconnect' && partnerId) {
    // Revendedores e parceiros podem bloquear suas próprias ativações pelos mecanismos existentes,
    // mas não podem revogar remotamente o acesso a todas as listas do mesmo dispositivo.
    throw new AppError(403, 'FORBIDDEN', 'Desconectar a sessão inteira é exclusivo da administração.');
  }
  const id = randomUUID();
  await sequelize.query(`INSERT INTO device_remote_commands
    (id, activation_id, device_id, type, target_activation_id, status, actor_type, actor_id,
      note, payload, expires_at, created_at, updated_at)
    VALUES (:id,:activationId,:deviceId,:type,:target,'pending',:actorType,:actorId,
      :note,CAST(:payload AS jsonb),now()+interval '3 minutes',now(),now())`, { replacements: {
    id, activationId, deviceId: source.device_id, type, target: type === 'switch-list' ? targetActivationId : null,
    actorType: String(actor?.type || 'admin'), actorId: String(actor?.id || 'unknown'),
    note: type === 'show-message' ? null : (type === 'test-expiry-notice' ? `Simulação de ${payload.daysLeft} dia(s)` : (note || null)), payload: payload ? JSON.stringify(payload) : null,
  } });
  await audit({ actor, action: 'device.remote.command', entityType: 'activation', entityId: activationId,
    metadata: { commandId: id, type, targetActivationId: type === 'switch-list' ? targetActivationId : null, ...(type === 'test-expiry-notice' ? { testDaysLeft: payload.daysLeft } : {}) } });
  broadcastDeviceHint({ topic: 'remote-command', activationId, deviceId: source.device_id });
  // Reentrega o AVISO, não o comando: o ACK continua idempotente no banco.
  // Ajuda quando uma notificação WSS ou long-poll se perde durante reconexão.
  for (const delay of [25000, 60000, 115000]) {
    const t = setTimeout(() => broadcastDeviceHint({ topic: 'remote-command', activationId, deviceId: source.device_id }), delay);
    t.unref?.();
  }
  return { id, type, status: 'pending', expiresAt: new Date(Date.now() + maxMinutes * 60_000) };
}

// Apenas uma entrega por vez por comando, com lease de 20s para reconexões.
// Um único GET pode conter até 4 comandos; televisão deve deduplicar por ID.
export async function claimRemoteCommands(activationId, transport = 'https', deviceId = null) {
  // Comandos de aparelho (mensagem/reset/cache/catálogo) enviados a uma ativação ANTIGA (lista removida e subida de novo) também
  // chegam à TV pela sessão nova: o painel pode estar com a linha velha aberta.
  return read(`WITH chosen AS (
      SELECT id FROM device_remote_commands
      WHERE (activation_id=:activationId OR (CAST(:deviceId AS uuid) IS NOT NULL AND device_id=CAST(:deviceId AS uuid) AND type IN ('show-message','reset-app','clear-cache','refresh-catalog'))) AND expires_at>now()
        AND (status='pending' OR (status='delivered' AND delivered_at<now()-interval '20 seconds'))
      ORDER BY created_at ASC LIMIT 4 FOR UPDATE SKIP LOCKED
    ) UPDATE device_remote_commands d
      SET status='delivered', delivered_at=now(), updated_at=now(), delivery_count=delivery_count+1,
          transport=:transport
      FROM chosen WHERE d.id=chosen.id
      RETURNING d.id, d.type, d.payload, d.target_activation_id AS "targetActivationId", d.expires_at AS "expiresAt"`,
    { activationId, deviceId, transport: String(transport).slice(0, 24) });
}

/** Fila por APARELHO: usada pela conexão por MAC (canal único da TV). Entrega comandos de qualquer lista do aparelho. */
export async function claimRemoteCommandsForDevice(deviceId, transport = 'wss') {
  return read(`WITH chosen AS (
      SELECT id FROM device_remote_commands
      WHERE device_id=:deviceId AND expires_at>now()
        AND (status='pending' OR (status='delivered' AND delivered_at<now()-interval '20 seconds'))
      ORDER BY created_at ASC LIMIT 4 FOR UPDATE SKIP LOCKED
    ) UPDATE device_remote_commands d
      SET status='delivered', delivered_at=now(), updated_at=now(), delivery_count=delivery_count+1, transport=:transport
      FROM chosen WHERE d.id=chosen.id
      RETURNING d.id, d.type, d.payload, d.target_activation_id AS "targetActivationId", d.expires_at AS "expiresAt"`,
    { deviceId, transport: String(transport).slice(0, 24) });
}

const safeResult = input => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const allowed = ['rttMs','networkUp','osMajor','transport','failoverAccepted','originRttMs','originHttpStatus'];
  const output = {};
  for (const key of allowed) {
    const value = input[key];
    if (typeof value === 'boolean') output[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 30000) output[key] = Math.round(value);
    else if (key === 'transport' && ['wss','https-legacy'].includes(value)) output[key] = value;
  }
  return output;
};
export async function acknowledgeRemoteCommand({ id, activationId = null, deviceId = null, status, errorCode = null, result = null }) {
  const scopeSql = activationId && deviceId ? "(activation_id=:activationId OR (device_id=:deviceId AND type IN ('show-message','reset-app','clear-cache','refresh-catalog')))"
    : activationId ? 'activation_id=:activationId' : 'device_id=:deviceId';
  if (!resultStatuses.has(status)) throw new AppError(422, 'INVALID_ACK', 'Resultado de comando inválido.');
  const [updated] = await read(`UPDATE device_remote_commands SET
      status=:status, error_code=:errorCode, result=CAST(:result AS jsonb), executed_at=now(), updated_at=now()
    WHERE id=:id AND ${scopeSql} AND expires_at>now()
      AND status='delivered'
    RETURNING id,type,status,activation_id AS "rowActivationId"`, { id, activationId, deviceId, status, errorCode, result: result ? JSON.stringify(safeResult(result)) : null });
  if (!updated) {
    const [existing] = await read(`SELECT status FROM device_remote_commands WHERE id=:id AND ${scopeSql}`, { id, activationId, deviceId });
    if (existing?.status === status) return { ok: true, duplicate: true };
    throw new AppError(409, 'COMMAND_NOT_DELIVERED', 'Comando inexistente, expirado ou não entregue.');
  }
  const disconnectId = activationId || updated.rowActivationId;
  if (updated.type === 'disconnect' && status === 'executed' && disconnectId) {
    // O ACK é enviado ANTES de a TV apagar seus tokens. Impede reuso após o logout.
    await DeviceSession.update({ revokedAt: new Date() }, { where: { activationId: disconnectId, revokedAt: null } });
    broadcastDeviceHint({ topic: 'session', activationId: disconnectId });
  }
  return { ok: true };
}

export async function remoteControlOverview(activationId, partnerId = null) {
  const source = await assertControlScope(activationId, partnerId);
  await sequelize.query(`UPDATE device_remote_commands SET status='expired',updated_at=now()
    WHERE activation_id=:activationId AND status IN ('pending','delivered') AND expires_at<=now()`, { replacements: { activationId } });
  const history = await read(`SELECT id,type,target_activation_id AS "targetActivationId",status,transport,
     error_code AS "errorCode",result,note,created_at AS "createdAt",delivered_at AS "deliveredAt",
     executed_at AS "executedAt", expires_at AS "expiresAt"
     FROM device_remote_commands WHERE activation_id=:activationId
     ORDER BY created_at DESC LIMIT 15`, { activationId });
  return { deviceId: source.device_id, activationId, activationStatus: source.status, connection: transportForActivation(activationId), live: liveForDevice(activationId),
    lists: await accessibleLists(source, partnerId), quality:await qualityForActivation(activationId,partnerId), history };
}

// Retenção limitada: só apaga registros antigos, sem tocar em comandos pendentes recentes.
export async function pruneRemoteCommands() {
  await sequelize.query(`DELETE FROM device_remote_commands WHERE id IN
    (SELECT id FROM device_remote_commands WHERE created_at < now()-interval '7 days' LIMIT 2000)`);
}
