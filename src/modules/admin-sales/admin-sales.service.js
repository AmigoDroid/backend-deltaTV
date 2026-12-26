import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/models/index.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { paged } from "../../shared/pagination.js";

/**
 * Quanto cada Admin vendeu e quanto disso é da DeltaTV.
 *
 * Automáticas: pedidos pagos do Revenda Pro e cobranças pagas da rede em que o dinheiro caiu na conta do Admin.
 * Manuais: o que ele vendeu por fora. A parte da DeltaTV é gravada na venda; mudar a regra só mexe nas vendas
 * a partir da vigência escolhida. Saldo = soma das partes − pagamentos confirmados (admin_payments).
 */
export const SOURCES = ["revenda_pro", "network", "manual"];
export const MAX_SALE_CENTS = 1_000_000_000; // R$ 10 milhões por lançamento
const TZ = "'America/Sao_Paulo'";

const select = (sql, replacements = {}, transaction) => sequelize.query(sql, { type: QueryTypes.SELECT, replacements, transaction });
const run = (sql, replacements = {}, transaction) => sequelize.query(sql, { replacements, transaction });
// Importação e troca de regra não podem se cruzar: uma venda ficaria com a regra antiga.
const lock = (t) => run("SELECT pg_advisory_xact_lock(hashtext('admin_sales'))", {}, t);

const ruleAt = (admin, when) => `LEFT JOIN LATERAL (SELECT kind, value FROM admin_share_rules WHERE admin_user_id = ${admin} AND effective_from <= ${when} ORDER BY id DESC LIMIT 1) r ON TRUE`;
// O valor fixo nunca passa do valor da própria venda.
const SHARE = (amount) => `CASE r.kind WHEN 'percent' THEN round(${amount}::numeric * r.value / 10000)::bigint WHEN 'fixed' THEN LEAST(r.value::bigint, ${amount}) ELSE 0 END`;

/* ---------- vendas automáticas ---------- */

const PAID = `
  SELECT 'revenda_pro' AS source, o.id AS source_id, o.network_id AS admin_id, p.name AS customer,
    CASE WHEN o.kind = 'monthly' THEN 'Mensalidade do painel' WHEN o.kind = 'panel_extra' THEN 'Painel IPTV extra' ELSE o.credits || ' crédito(s)' END AS description,
    o.amount_cents::bigint AS amount, COALESCE(o.paid_at, o.created_at) AS sold_at
  FROM revenda_pro_orders o JOIN partners p ON p.id = o.partner_id WHERE o.status = 'paid' AND o.seller_partner_id IS NULL
  UNION ALL
  SELECT 'network', c.id, c.owner_admin_id, p.name,
    CASE c.kind WHEN 'renewal' THEN 'Renovação ' || COALESCE(c.plan_to, '') WHEN 'upgrade' THEN 'Upgrade para ' || COALESCE(c.plan_to, '') ELSE 'Cobrança avulsa' END,
    COALESCE(c.paid_amount_cents, c.amount_cents)::bigint, COALESCE(c.paid_at, c.created_at)
  FROM admin_network_charges c JOIN partners p ON p.id = c.partner_id WHERE c.status = 'paid'`;

/** Traz as vendas pagas que ainda não estão aqui e cancela as que deixaram de estar pagas. Pode rodar quantas vezes quiser. */
export async function sync() {
  return sequelize.transaction(async (t) => {
    await lock(t);
    const added = await select(`INSERT INTO admin_sales (admin_user_id, admin_name, source, source_id, customer, description, amount_cents, sold_at, share_kind, share_value, share_cents, created_by)
      SELECT u.id, left(u.name, 160), s.source, s.source_id, left(s.customer, 160), left(trim(s.description), 200), s.amount, s.sold_at,
        COALESCE(r.kind, 'none'), COALESCE(r.value, 0), ${SHARE("s.amount")}, 'Automático'
      FROM (${PAID}) s JOIN admin_users u ON u.id = s.admin_id AND u.role = 'admin' ${ruleAt("u.id", "s.sold_at")}
      WHERE s.amount > 0 AND NOT EXISTS (SELECT 1 FROM admin_sales x WHERE x.source = s.source AND x.source_id = s.source_id)
      ON CONFLICT (source, source_id) DO NOTHING RETURNING id`, {}, t);
    await run(`UPDATE admin_sales s SET status = 'cancelled', cancel_reason = 'O pagamento deixou de constar como pago.', cancelled_by = 'Automático', cancelled_at = now()
      WHERE s.status = 'active' AND ((s.source = 'revenda_pro' AND EXISTS (SELECT 1 FROM revenda_pro_orders o WHERE o.id = s.source_id AND o.status <> 'paid'))
        OR (s.source = 'network' AND EXISTS (SELECT 1 FROM admin_network_charges c WHERE c.id = s.source_id AND c.status <> 'paid')))`, {}, t);
    return { added: added.length };
  });
}
// Falha na importação não impede de ver o que já está registrado.
const syncSafe = () => sync().catch((e) => console.error("[admin-sales] importação falhou:", e.message));

/* ---------- lançamento manual ---------- */

async function adminOf(id, transaction) {
  const [admin] = await select("SELECT id, name FROM admin_users WHERE id = :id AND role = 'admin' AND deleted_at IS NULL", { id }, transaction);
  if (!admin) throw notFound("Admin");
  return admin;
}

/** `requestId` vem da tela: repetir o envio devolve a mesma venda em vez de lançar outra. */
export async function register({ adminId, requestId, amountCents, soldOn, customer, description }, actor) {
  const id = await sequelize.transaction(async (t) => {
    await lock(t);
    const admin = await adminOf(adminId, t);
    const [{ future }] = await select(`SELECT :soldOn::date > (now() AT TIME ZONE ${TZ})::date AS future`, { soldOn }, t);
    if (future) throw new AppError(422, "FUTURE_DATE", "A data da venda não pode ser no futuro.");
    // Meio-dia do dia informado; se for hoje, agora. Assim a regra criada hoje já vale para a venda de hoje.
    const [row] = await select(`INSERT INTO admin_sales (admin_user_id, admin_name, source, source_id, customer, description, amount_cents, sold_at, share_kind, share_value, share_cents, created_by)
      SELECT :adminId, :name, 'manual', :requestId, :customer, :description, d.amount, d.sold_at, COALESCE(r.kind, 'none'), COALESCE(r.value, 0), ${SHARE("d.amount")}, :by
      FROM (SELECT :amountCents::bigint AS amount, CASE WHEN :soldOn::date = (now() AT TIME ZONE ${TZ})::date THEN now() ELSE (:soldOn::date + time '12:00') AT TIME ZONE ${TZ} END AS sold_at) d
      ${ruleAt("CAST(:adminId AS uuid)", "d.sold_at")}
      ON CONFLICT (source, source_id) DO NOTHING RETURNING id`, {
      adminId, name: admin.name.slice(0, 160), requestId, customer: customer || null, description: description || null, amountCents, soldOn, by: String(actor?.name || "Admin").slice(0, 160),
    }, t);
    if (!row) {
      const [same] = await select("SELECT id FROM admin_sales WHERE source = 'manual' AND source_id = :requestId AND admin_user_id = :adminId", { requestId, adminId }, t);
      if (!same) throw new AppError(409, "DUPLICATE_REQUEST", "Este lançamento já foi usado. Atualize a tela e tente de novo.");
      return same.id;
    }
    await audit({ actor, action: "admin_sale.register", entityType: "admin_sale", entityId: row.id, metadata: { adminId, amountCents, soldOn }, transaction: t });
    return row.id;
  });
  return one(id);
}

export async function cancel(id, { reason }, actor) {
  await sequelize.transaction(async (t) => {
    const [row] = await select(`UPDATE admin_sales SET status = 'cancelled', cancel_reason = :reason, cancelled_by = :by, cancelled_at = now()
      WHERE id = :id AND status = 'active' RETURNING admin_user_id AS "adminId", amount_cents::float8 AS "amountCents"`, { id, reason, by: String(actor?.name || "Superadmin").slice(0, 160) }, t);
    if (!row) throw new AppError(409, "SALE_NOT_ACTIVE", "Venda não encontrada ou já cancelada.");
    await audit({ actor, action: "admin_sale.cancel", entityType: "admin_sale", entityId: id, metadata: { ...row, reason }, transaction: t });
  });
  return one(id);
}

/* ---------- regra da DeltaTV ---------- */

const RULE = `kind, value, effective_from AS "effectiveFrom", actor_name AS "actorName", created_at AS "createdAt"`;
export async function ruleHistory(adminId) {
  return select(`SELECT ${RULE} FROM admin_share_rules WHERE admin_user_id = :adminId ORDER BY id DESC LIMIT 50`, { adminId });
}

/** `from` (AAAA-MM-DD) recalcula as vendas desde aquele dia; sem ele a regra vale só daqui para a frente. */
export async function setRule(adminId, { kind, value, from }, actor) {
  await syncSafe(); // o que já foi pago entra antes, com a regra que valia
  const updated = await sequelize.transaction(async (t) => {
    await lock(t);
    await adminOf(adminId, t);
    const [rule] = await select(`INSERT INTO admin_share_rules (admin_user_id, kind, value, effective_from, actor_name)
      SELECT :adminId, :kind, :value, ${from ? `LEAST(:from::date::timestamp AT TIME ZONE ${TZ}, now())` : "now()"}, :by RETURNING effective_from`,
    { adminId, kind, value: kind === "none" ? 0 : value, from: from ?? null, by: String(actor?.name || "Superadmin").slice(0, 160) }, t);
    const rows = await select(`UPDATE admin_sales s SET share_kind = r.kind, share_value = r.value, share_cents = ${SHARE("s.amount_cents")}
      FROM (SELECT :kind::varchar AS kind, :value::int AS value) r WHERE s.admin_user_id = :adminId AND s.status = 'active' AND s.sold_at >= :since RETURNING s.id`,
    { adminId, kind, value: kind === "none" ? 0 : value, since: rule.effective_from }, t);
    await audit({ actor, action: "admin_share_rule.set", entityType: "admin_user", entityId: adminId, metadata: { kind, value, from: from ?? null, recalculated: rows.length }, transaction: t });
    return rows.length;
  });
  return { recalculated: updated, history: await ruleHistory(adminId) };
}

/* ---------- consultas ---------- */

const COLUMNS = `s.id, s.admin_user_id AS "adminId", s.admin_name AS "adminName", s.source, s.customer, s.description, s.amount_cents::float8 AS "amountCents",
  s.sold_at AS "soldAt", s.share_kind AS "shareKind", s.share_value AS "shareValue", s.share_cents::float8 AS "shareCents", s.status,
  s.cancel_reason AS "cancelReason", s.cancelled_by AS "cancelledBy", s.created_by AS "createdBy"`;
const one = async (id) => (await select(`SELECT ${COLUMNS} FROM admin_sales s WHERE s.id = :id`, { id }))[0];

function filterOf({ adminId, source, from, to }) {
  const parts = ["TRUE"], params = {};
  if (adminId) { parts.push("s.admin_user_id = :adminId"); params.adminId = adminId; }
  if (source) { parts.push("s.source = :source"); params.source = source; }
  if (from) { parts.push(`s.sold_at >= :from::date::timestamp AT TIME ZONE ${TZ}`); params.from = from; }
  if (to) { parts.push(`s.sold_at < (:to::date + 1)::timestamp AT TIME ZONE ${TZ}`); params.to = to; }
  return { where: parts.join(" AND "), params };
}
const SUMS = `COALESCE(sum(s.amount_cents) FILTER (WHERE s.status = 'active'),0)::float8 AS sold,
  COALESCE(sum(s.share_cents) FILTER (WHERE s.status = 'active'),0)::float8 AS share, count(*) FILTER (WHERE s.status = 'active')::int AS count`;

export async function list(filters, { page, pageSize }) {
  await syncSafe();
  const { where, params } = filterOf(filters);
  const [rows, [{ total, ...totals }]] = await Promise.all([
    select(`SELECT ${COLUMNS} FROM admin_sales s WHERE ${where} ORDER BY s.sold_at DESC, s.id LIMIT :limit OFFSET :offset`, { ...params, limit: pageSize, offset: (page - 1) * pageSize }),
    select(`SELECT count(*)::int AS total, ${SUMS} FROM admin_sales s WHERE ${where}`, params),
  ]);
  return { ...paged(rows, total, { page, pageSize }), totals };
}

/** Uma linha por Admin: vendas e parte no período; saldo e pagamentos são sempre do total. */
export async function byAdmin({ adminId, from, to } = {}) {
  await syncSafe();
  const { where, params } = filterOf({ from, to });
  return select(`SELECT u.id AS "adminId", u.name AS "adminName", u.email AS "adminEmail", COALESCE(p.sold,0) AS sold, COALESCE(p.share,0) AS share, COALESCE(p.count,0) AS count,
      COALESCE(a.share,0) AS "shareTotal", COALESCE(pay.paid,0) AS paid, COALESCE(a.share,0) - COALESCE(pay.paid,0) AS balance, r.rule
    FROM admin_users u
    LEFT JOIN (SELECT s.admin_user_id, ${SUMS} FROM admin_sales s WHERE ${where} GROUP BY 1) p ON p.admin_user_id = u.id
    LEFT JOIN (SELECT s.admin_user_id, ${SUMS} FROM admin_sales s GROUP BY 1) a ON a.admin_user_id = u.id
    LEFT JOIN (SELECT admin_user_id, sum(paid_amount_cents)::float8 AS paid FROM admin_payments WHERE status = 'paid' GROUP BY 1) pay ON pay.admin_user_id = u.id
    LEFT JOIN LATERAL (SELECT json_build_object('kind', kind, 'value', value, 'effectiveFrom', effective_from) AS rule FROM admin_share_rules WHERE admin_user_id = u.id ORDER BY id DESC LIMIT 1) r ON TRUE
    WHERE u.role = 'admin' AND ${adminId ? "u.id = :adminId" : "(u.deleted_at IS NULL OR a.count > 0)"} ORDER BY sold DESC, u.name`, { ...params, ...(adminId ? { adminId } : {}) });
}
export const summary = async (adminId) => (await byAdmin({ adminId }))[0];
