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
const MINE = `c.type='show-message' AND c.actor_id=:actorId AND (c.note IS NULL OR c.note LIKE 'broadcast:%')`;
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

/** Tudo o que esta conta mandou para as TVs: os comunicados e também as mensagens enviadas a uma TV só. */
export async function listTvMessages(actor) {
  const data = await q(`SELECT COALESCE(substring(c.note FROM 11), c.id::text) AS id, bool_and(c.note IS NULL) AS single,
      min(c.created_at) AS "createdAt", max(c.payload->>'text') AS text, count(*)::int AS total,
      count(*) FILTER (WHERE c.status='executed')::int AS shown,
      count(*) FILTER (WHERE c.status IN ('failed','refused'))::int AS failed,
      count(*) FILTER (WHERE c.status IN ('pending','delivered') AND c.expires_at>now())::int AS waiting,
      count(*) FILTER (WHERE c.status='cancelled')::int AS cancelled,
      max(c.expires_at) AS "expiresAt",
      CASE WHEN bool_and(c.note IS NULL) THEN max(trim(a.mac)) END AS mac,
      CASE WHEN bool_and(c.note IS NULL) THEN max((SELECT r.name FROM reseller_clients r WHERE r.partner_id=a.partner_id AND trim(r.mac)=trim(a.mac) LIMIT 1)) END AS client
    FROM device_remote_commands c LEFT JOIN activations a ON a.id=c.activation_id
    WHERE ${MINE} GROUP BY COALESCE(substring(c.note FROM 11), c.id::text) ORDER BY min(c.created_at) DESC LIMIT 50`, { actorId: String(actor?.id || 'unknown') });
  return { data };
}
/** Apaga uma mensagem (`id`) ou todas da conta. A TV que ainda não recebeu deixa de receber. */
export async function deleteTvMessages({ actor, id = null }) {
  const [r] = await q(`WITH gone AS (DELETE FROM device_remote_commands c WHERE ${MINE}
      AND (CAST(:id AS text) IS NULL OR COALESCE(substring(c.note FROM 11), c.id::text)=:id)
      RETURNING COALESCE(substring(c.note FROM 11), c.id::text) AS message)
    SELECT count(DISTINCT message)::int AS deleted FROM gone`, { actorId: String(actor?.id || 'unknown'), id });
  if (r.deleted) await audit({ actor, action: id ? 'tv.message.deleted' : 'tv.message.cleared', entityType: 'tv_broadcast', entityId: id, metadata: { deleted: r.deleted } });
  return { deleted: r.deleted };
}

export async function cancelBroadcast({ actor, id }) {
  const rows = await q(`UPDATE device_remote_commands SET status='cancelled', updated_at=now()
    WHERE note=:note AND actor_id=:actorId AND status IN ('pending','delivered') RETURNING id`,
    { note: `broadcast:${id}`, actorId: String(actor?.id || 'unknown') });
  await audit({ actor, action: 'tv.broadcast.cancelled', entityType: 'tv_broadcast', entityId: id, metadata: { cancelled: rows.length } });
  return { cancelled: rows.length };
}
