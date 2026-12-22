import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { env } from "../../config/env.js";
import { flushPresence } from "../devices/presence.js";
import { OWN_ACTIVATIONS, TODAY } from "../clients/client.sql.js";

/**
 * Tela inicial do portal (GET /api/v1/partner/dashboard). Só leitura; o partnerId vem do token.
 * "Minhas TVs" = mesma regra da lista de clientes (parceria/código do revendedor ou licença de que ele é dono).
 * "Ativa" = vínculo ativo e, quando há licença, ela está ativa e dentro da validade.
 */
const select = (query, replacements) => sequelize.query(query, { replacements, type: QueryTypes.SELECT });

const LIVE = "(x.license_ref IS NULL OR (l.status = 'active' AND l.expires_at > now()))";
const MINE = `WITH mine AS (${OWN_ACTIVATIONS})`;

export async function panelDashboard(partnerId) {
  await flushPresence(); // grava os sinais recentes desta instância antes de contar
  const window = Math.trunc(env.presenceWindowSeconds);
  const r = { p: partnerId };
  const [platforms, [presence], [tree], [clients], overdue] = await Promise.all([
    select(`${MINE} SELECT d.platform, count(DISTINCT d.id)::int AS active
              FROM mine x JOIN devices d ON d.id = x.device_id LEFT JOIN licenses l ON l.id = x.license_ref
             WHERE x.status = 'active' AND ${LIVE}
             GROUP BY d.platform`, r),
    select(`${MINE} SELECT
              count(DISTINCT d.id) FILTER (WHERE d.last_seen_at >= now() - (${window} * interval '1 second'))::int AS online,
              count(DISTINCT d.id) FILTER (WHERE (d.last_seen_at AT TIME ZONE 'America/Sao_Paulo')::date = ${TODAY})::int AS today
              FROM mine x JOIN devices d ON d.id = x.device_id`, r),
    select(`WITH RECURSIVE tree AS (
              SELECT id FROM partners WHERE id = :p
              UNION
              SELECT c.id FROM partners c JOIN tree t ON c.parent_partner_id = t.id
            )
            SELECT count(DISTINCT a.device_id)::int AS active
              FROM activations a
              LEFT JOIN licenses l ON l.id = COALESCE(a.granted_license_id, a.license_id)
             WHERE a.status = 'active'
               AND (a.partner_id IN (SELECT id FROM tree) OR l.owner_partner_id IN (SELECT id FROM tree))
               AND (l.id IS NULL OR (l.status = 'active' AND l.expires_at > now()))`, r),
    select(`SELECT count(*) FILTER (WHERE NOT is_trial)::int AS total, count(*) FILTER (WHERE due_date < ${TODAY} AND NOT is_trial)::int AS overdue,
                   count(*) FILTER (WHERE is_trial AND (trial_ends_at IS NULL OR trial_ends_at > now()))::int AS trials_active,
                   count(*) FILTER (WHERE is_trial AND trial_ends_at <= now())::int AS trials_ended
              FROM reseller_clients WHERE partner_id = :p AND (group_id IS NULL OR group_id = id)`, r),
    select(`SELECT mac, name, phone, (due_date - ${TODAY})::int AS days_left
              FROM reseller_clients WHERE partner_id = :p AND due_date < ${TODAY} AND NOT is_trial AND (group_id IS NULL OR group_id = id)
             ORDER BY due_date DESC LIMIT 20`, r),
  ]);
  const active = platforms.reduce((n, p) => n + p.active, 0);
  return {
    active,
    activeTree: tree.active,
    online: presence.online,
    accessesToday: presence.today,
    clients: clients.total,
    overdueTotal: clients.overdue,
    trials: { active: clients.trials_active, ended: clients.trials_ended },
    platforms: Object.fromEntries(platforms.map((p) => [p.platform ?? "other", { active: p.active }])),
    overdue: overdue.map((c) => ({ mac: String(c.mac).trim(), name: c.name, phone: c.phone, daysLeft: c.days_left })),
  };
}
