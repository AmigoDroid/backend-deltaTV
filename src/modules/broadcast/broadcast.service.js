/** Comunicado em massa para TVs (mensagem instantânea). O alcance vem SEMPRE do token do remetente:
 * - Revenda: apenas as TVs das suas listas (nunca as de revendas abaixo na rede).
 * - Superadmin: todas as TVs de todas as redes.
 * Reaproveita o comando remoto `show-message`, que chega pelo canal por MAC (com ou sem lista ativa).
 */
import { randomUUID } from 'node:crypto';
import { QueryTypes } from 'sequelize';
import { sequelize } from '../../db/sequelize.js';
import { AppError } from '../../shared/errors.js';
import { audit } from '../../shared/audit.js';
import { wakeDevices } from '../../realtime/device-channel.js';

const q = (sql, replacements = {}, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
const SCOPE = `FROM activations a
  LEFT JOIN licenses g ON g.id=a.granted_license_id
  LEFT JOIN licenses l ON l.id=a.license_id
  WHERE a.status <> 'revoked' AND a.device_id IS NOT NULL
    AND (CAST(:global AS boolean) OR a.partner_id=CAST(:partner AS uuid) OR COALESCE(g.owner_partner_id,l.owner_partner_id)=CAST(:partner AS uuid))`;
const scopeParams = s => ({ global: !!s.global, partner: s.global ? null : s.partner });
export const TTL_MINUTES = [10, 60, 360, 1440];

export async function previewBroadcast(scope) {
  const [r] = await q(`SELECT count(DISTINCT a.device_id)::int AS total ${SCOPE}`, scopeParams(scope));
  return { total: r?.total || 0 };
}

export async function sendBroadcast({ scope, actor, text, ttlMinutes, requestId }) {
  if (!scope.global && !scope.partner) throw new AppError(403, 'FORBIDDEN', 'Conta sem permissão para enviar comunicados.');
  const clean = String(text || '').trim().replace(/[\u0000-\u001f]/g, ' ');
  if (clean.length < 3 || clean.length > 180) throw new AppError(422, 'MESSAGE_INVALID', 'A mensagem deve ter entre 3 e 180 caracteres.');
  if (!TTL_MINUTES.includes(ttlMinutes)) throw new AppError(422, 'TTL_INVALID', 'Validade inválida.');
  const note = `broadcast:${requestId}`;
  const actorId = String(actor?.id || 'unknown');
  // Mesmo requestId = mesmo envio (duplo clique/retentativa não duplica mensagens).
  const [old] = await q(`SELECT count(*)::int AS total FROM device_remote_commands WHERE note=:note AND actor_id=:actorId`, { note, actorId });
  if (old?.total) return { id: requestId, total: old.total, repeated: true };
  const rows = await q(`INSERT INTO device_remote_commands
      (id, activation_id, device_id, type, status, actor_type, actor_id, note, payload, expires_at, created_at, updated_at)
    SELECT gen_random_uuid(), x.activation_id, x.device_id, 'show-message', 'pending', :actorType, :actorId, :note,
      CAST(:payload AS jsonb), now() + (:ttl * interval '1 minute'), now(), now()
    FROM (SELECT DISTINCT ON (a.device_id) a.device_id, a.id AS activation_id ${SCOPE}
          ORDER BY a.device_id, a.activated_at DESC, a.id) x
    RETURNING device_id`, { ...scopeParams(scope), actorType: String(actor?.type || 'admin'), actorId, note,
    payload: JSON.stringify({ text: clean, broadcast: true }), ttl: ttlMinutes });
  if (!rows.length) throw new AppError(400, 'NO_RECIPIENTS', 'Nenhuma TV disponível para este envio.');
  await audit({ actor, action: 'tv.broadcast.sent', entityType: 'tv_broadcast', entityId: requestId,
    metadata: { total: rows.length, global: !!scope.global, ttlMinutes } });
  wakeDevices(rows.map(r => r.device_id));
  return { id: requestId, total: rows.length, repeated: false };
}

export async function listBroadcasts(actor) {
  const data = await q(`SELECT substring(note FROM 11) AS id, min(created_at) AS "createdAt", max(payload->>'text') AS text,
      count(*)::int AS total,
      count(*) FILTER (WHERE status='executed')::int AS shown,
      count(*) FILTER (WHERE status IN ('failed','refused'))::int AS failed,
      count(*) FILTER (WHERE status IN ('pending','delivered') AND expires_at>now())::int AS waiting,
      count(*) FILTER (WHERE status='cancelled')::int AS cancelled,
      max(expires_at) AS "expiresAt"
    FROM device_remote_commands WHERE note LIKE 'broadcast:%' AND actor_id=:actorId
    GROUP BY note ORDER BY min(created_at) DESC LIMIT 20`, { actorId: String(actor?.id || 'unknown') });
  return { data };
}

export async function cancelBroadcast({ actor, id }) {
  const rows = await q(`UPDATE device_remote_commands SET status='cancelled', updated_at=now()
    WHERE note=:note AND actor_id=:actorId AND status IN ('pending','delivered') RETURNING id`,
    { note: `broadcast:${id}`, actorId: String(actor?.id || 'unknown') });
  await audit({ actor, action: 'tv.broadcast.cancelled', entityType: 'tv_broadcast', entityId: id, metadata: { cancelled: rows.length } });
  return { cancelled: rows.length };
}
