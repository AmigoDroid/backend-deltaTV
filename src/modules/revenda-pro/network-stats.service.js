import { QueryTypes } from "sequelize";
import { env } from "../../config/env.js";
import { sequelize } from "../../db/models/index.js";
import { flushPresence } from "../devices/presence.js";
import { avatarVersion, findAvatarOwners, getPartnerAvatarImages } from "../partners/partner-avatar.service.js";
import { logoPath } from "./brand.service.js";

/** Números da rede de cada conta do Revenda Pro (só leitura): quem está abaixo, em quantos degraus, e o que cada degrau tem. */
const select = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });

/** Mesma regra de panelState (panel.policy.js), em SQL. */
export const STATE_SQL = `CASE WHEN p.status<>'active' THEN 'blocked'
  WHEN p.ends_at + (CASE WHEN p.panel_plan='paid' THEN COALESCE(p.panel_grace_days,0) ELSE 0 END) * interval '1 day' <= now() THEN 'disabled'
  WHEN p.panel_plan='trial' THEN 'trial' WHEN p.ends_at <= now() THEN 'grace' ELSE 'active' END`;
/** O painel desta conta está funcionando (teste no prazo, pago ou na carência)? Vencido, suspenso, bloqueado ou excluído: não. */
export async function panelWorking(partnerId) {
  const [row] = await select(`SELECT ${STATE_SQL} NOT IN ('disabled', 'blocked') AS ok FROM partners p WHERE p.id = :partnerId`, { partnerId });
  return Boolean(row?.ok);
}
const LIVE = "p.panel_plan IS NOT NULL AND p.status<>'deleted'";
/** Topo de uma rede: ninguém do Revenda Pro acima. */
export const TOP_SQL = `(p.parent_partner_id IS NULL OR NOT EXISTS (SELECT 1 FROM partners up WHERE up.id=p.parent_partner_id AND up.panel_plan IS NOT NULL AND up.status<>'deleted'))`;

const COUNTS = `count(*)::int AS total,
  count(*) FILTER (WHERE x.state='active')::int AS active, count(*) FILTER (WHERE x.state='trial')::int AS trial,
  count(*) FILTER (WHERE x.state IN ('grace','disabled'))::int AS late, count(*) FILTER (WHERE x.state='blocked')::int AS blocked,
  COALESCE(sum(x.clients),0)::int AS clients, COALESCE(sum(x.devices),0)::int AS devices, COALESCE(sum(x.online),0)::int AS online,
  COALESCE(sum(x.credits),0)::int AS credits`;
/** Uma linha por conta de `tree` (colunas root, id, depth) com situação, clientes, TVs e saldo. */
const PER_ACCOUNT = `SELECT t.root, t.depth, ${STATE_SQL} AS state, p.revenda_house AS house, p.ends_at,
    (SELECT count(*) FROM reseller_clients c WHERE c.partner_id=p.id) AS clients, d.devices, d.online, COALESCE(w.balance,0) AS credits
  FROM tree t JOIN partners p ON p.id=t.id LEFT JOIN credit_wallets w ON w.partner_id=p.id
  LEFT JOIN LATERAL (SELECT count(*) AS devices, count(*) FILTER (WHERE a.status='active' AND dv.last_seen_at >= now() - (:window * interval '1 second')) AS online
    FROM activations a LEFT JOIN devices dv ON dv.id=a.device_id WHERE a.partner_id=p.id AND a.status<>'revoked') d ON true`;
const treeFrom = (seed) => `WITH RECURSIVE tree AS (${seed}
  UNION ALL SELECT t.root, p.id, t.depth+1 FROM partners p JOIN tree t ON p.parent_partner_id=t.id WHERE ${LIVE} AND t.depth<50)`;

/** Rede abaixo de cada conta: Map(id → { resellers, depth, clients, devices, online, credits, levels: [...] }). A própria conta não entra. */
export async function networksOf(ids) {
  const out = new Map(ids.map((id) => [id, { resellers: 0, depth: 0, clients: 0, devices: 0, online: 0, credits: 0, levels: [] }]));
  if (!ids.length) return out;
  await flushPresence().catch(() => {});
  const rows = await select(`${treeFrom("SELECT p.id AS root, p.id, 0 AS depth FROM partners p WHERE p.id IN (:ids)")}
    SELECT x.root, x.depth, ${COUNTS} FROM (${PER_ACCOUNT} WHERE t.depth>0) x GROUP BY x.root, x.depth ORDER BY x.root, x.depth`, { ids, window: env.presenceWindowSeconds });
  for (const { root, ...level } of rows) {
    const n = out.get(root);
    n.levels.push(level); n.depth = level.depth; n.resellers += level.total;
    for (const key of ["clients", "devices", "online", "credits"]) n[key] += level[key];
  }
  return out;
}

/** Créditos comprados e vendidos neste mês (horário de Brasília), pagos pelo painel. Map(id → { bought, boughtCents, sold, soldCents }). */
export async function monthOf(ids) {
  const out = new Map(ids.map((id) => [id, { bought: 0, boughtCents: 0, sold: 0, soldCents: 0 }]));
  if (!ids.length) return out;
  const since = "(date_trunc('month', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo')";
  const rows = await select(`SELECT partner_id AS id, 'bought' AS side, sum(n)::int AS n, sum(cents)::bigint AS cents FROM (
      SELECT partner_id, credits AS n, amount_cents AS cents FROM revenda_pro_orders WHERE partner_id IN (:ids) AND status='paid' AND kind='credits' AND paid_at >= ${since}
      UNION ALL SELECT partner_id, quantity, amount_cents FROM pix_charges WHERE partner_id IN (:ids) AND status='paid' AND purpose='credit' AND paid_at >= ${since}) b GROUP BY 1
    UNION ALL SELECT seller_partner_id, 'sold', sum(credits)::int, sum(amount_cents)::bigint FROM revenda_pro_orders
      WHERE seller_partner_id IN (:ids) AND status='paid' AND kind='credits' AND paid_at >= ${since} GROUP BY 1`, { ids });
  for (const r of rows) Object.assign(out.get(r.id), { [r.side]: r.n, [`${r.side}Cents`]: Number(r.cents) });
  return out;
}

/** Resumo de tudo que o admin enxerga. `owner`: undefined = todas as redes; null = só a DeltaTV; id = rede daquele Admin. */
export async function summaryOf(owner) {
  await flushPresence().catch(() => {});
  const scope = owner === undefined ? "" : "AND p.owner_admin_id IS NOT DISTINCT FROM :owner";
  const [row] = await select(`${treeFrom(`SELECT p.id AS root, p.id, 0 AS depth FROM partners p WHERE ${LIVE} ${scope} AND ${TOP_SQL}`)}
    SELECT ${COUNTS}, count(*) FILTER (WHERE x.depth=0)::int AS masters, COALESCE(max(x.depth)+1,0)::int AS depth,
      count(*) FILTER (WHERE x.state IN ('active','trial') AND NOT x.house AND x.ends_at < now() + interval '7 days')::int AS expiring FROM (${PER_ACCOUNT}) x`,
  { owner: owner ?? null, window: env.presenceWindowSeconds });
  return row;
}

/** Do topo da rede até quem está logo acima da conta. */
export const pathOf = (id) => select(`WITH RECURSIVE up AS (SELECT p.id, p.name, p.parent_partner_id, 0 AS depth FROM partners p WHERE p.id=:id
    UNION ALL SELECT p.id, p.name, p.parent_partner_id, up.depth+1 FROM partners p JOIN up ON p.id=up.parent_partner_id WHERE ${LIVE} AND up.depth<50)
  SELECT id, name FROM up WHERE depth>0 ORDER BY depth DESC`, { id });

const ORDERS = {
  recent: "p.created_at DESC", name: "lower(p.name)", expiry: "p.revenda_house, p.ends_at",
  devices: "(SELECT count(*) FROM activations a WHERE a.partner_id=p.id AND a.status<>'revoked') DESC",
  credits: "COALESCE((SELECT balance FROM credit_wallets w WHERE w.partner_id=p.id),0) DESC",
  network: `(WITH RECURSIVE n AS (SELECT p.id UNION ALL SELECT c.id FROM partners c JOIN n ON c.parent_partner_id=n.id WHERE c.panel_plan IS NOT NULL AND c.status<>'deleted') SELECT count(*) FROM n) DESC`,
};
export const SORTS = Object.keys(ORDERS);
const FILTERS = {
  active: `${STATE_SQL}='active'`, trial: `${STATE_SQL}='trial'`, late: `${STATE_SQL} IN ('grace','disabled')`, blocked: "p.status<>'active'",
  expiring: `${STATE_SQL} IN ('active','trial') AND NOT p.revenda_house AND p.ends_at < now() + interval '7 days'`,
};
export const STATES = Object.keys(FILTERS);

/** Ids de uma página da lista de contas, já filtrada e ordenada. `parent`: "top" ou o id de quem está acima. */
export async function pageOf({ owner, role, q, parent, state, sort = "recent", page, pageSize }) {
  const where = [LIVE]; const r = { limit: pageSize, offset: (page - 1) * pageSize };
  if (owner !== undefined) { where.push("p.owner_admin_id IS NOT DISTINCT FROM :owner"); r.owner = owner; }
  if (role) { where.push("p.distribution_role=:role"); r.role = role; }
  if (parent === "top") where.push(TOP_SQL);
  else if (parent) { where.push("p.parent_partner_id=:parent"); r.parent = parent; }
  if (state) where.push(`(${FILTERS[state]})`);
  if (q) { where.push("(p.name ILIKE :q OR p.contact_email ILIKE :q OR p.contact_phone ILIKE :q)"); r.q = `%${q.replace(/[%_\\]/g, "")}%`; }
  const from = `FROM partners p WHERE ${where.join(" AND ")}`;
  const [rows, [{ total }]] = await Promise.all([
    select(`SELECT p.id ${from} ORDER BY ${ORDERS[sort]}, p.id LIMIT :limit OFFSET :offset`, r), select(`SELECT count(*)::int AS total ${from}`, r)]);
  return { ids: rows.map((x) => x.id), total };
}

/** Ícone de cada conta: logo própria (endereço público) e a versão da foto de perfil. A foto em si vem de photosOf. */
export async function iconsOf(partners) {
  if (!partners.length) return new Map();
  const [logos, photos] = await Promise.all([
    select(`SELECT id, panel_brand_updated_at AS at FROM partners WHERE id IN (:ids) AND panel_brand_logo IS NOT NULL`, { ids: partners.map((p) => p.id) }),
    findAvatarOwners(partners)]);
  const at = new Map(logos.map((l) => [l.id, l.at]));
  return new Map(partners.map((p) => [p.id, { logoUrl: at.has(p.id) ? logoPath(p.id, at.get(p.id)) : null, photo: avatarVersion(photos.get(p.id)) }]));
}
/** Fotos de perfil, só das contas que este admin enxerga. */
export async function photosOf(ids, owner) {
  const rows = await select(`SELECT p.id FROM partners p WHERE p.id IN (:ids) AND ${LIVE} ${owner === undefined ? "" : "AND p.owner_admin_id IS NOT DISTINCT FROM :owner"}`, { ids, owner: owner ?? null });
  return { data: rows.length ? (await getPartnerAvatarImages(rows.map((r) => r.id))).map((x) => ({ id: x.partnerId, photo: x.avatarVersion, image: x.avatarData })) : [] };
}
