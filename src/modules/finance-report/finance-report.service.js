import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/models/index.js";
import { paged } from "../../shared/pagination.js";
import { byAdmin, sync as syncSales } from "../admin-sales/admin-sales.service.js";
import { NAMED_SQL, SOURCES_SQL } from "./finance-sources.js";

/**
 * Balanço geral. Cada pagamento é visto conforme quem olha (coluna `flow`):
 *   Superadmin: in = recebido pela DeltaTV | admins = recebido pelos Admins das redes deles | network = de revenda para revenda
 *   Admin:      in = recebido da rede dele | out = pago por ele à DeltaTV | network = o que a rede dele movimentou sem passar por ele
 * Os três nunca são somados: o mesmo dinheiro costuma passar por mais de um degrau.
 */
const TZ = "'America/Sao_Paulo'";
export const FLOWS = ["in", "admins", "out", "network"];
const select = (sql, replacements = {}, transaction) => sequelize.query(sql, { type: QueryTypes.SELECT, replacements, transaction });
const run = (sql, replacements = {}, transaction) => sequelize.query(sql, { replacements, transaction });

/* ---------- livro ---------- */

const FIELDS = "source, source_id, layer, admin_id, receiver_partner_id, receiver_name, payer_admin_id, payer_partner_id, payer_name, payer_email, category, description, credits, quantity, amount_cents, method, reference, confirmed_by, status, paid_at";
/**
 * Leva para o livro o que foi pago e atualiza o que mudou (devolvido, cancelado). Quem já está no livro mantém os nomes e a
 * rede da época. O que some da origem (conta apagada de vez) continua aqui. Pode rodar quantas vezes quiser.
 */
export async function sync(transaction) {
  const work = async (t) => {
    await run("SELECT pg_advisory_xact_lock(hashtext('finance_entries'))", {}, t);
    await run(`INSERT INTO finance_entries (${FIELDS}) SELECT ${FIELDS} FROM (${NAMED_SQL}) n
      WHERE n.status IN ('paid','refunded') AND n.amount_cents > 0 AND NOT EXISTS (SELECT 1 FROM finance_entries e WHERE e.source = n.source AND e.source_id = n.source_id)
      ON CONFLICT (source, source_id) DO NOTHING`, {}, t);
    await run(`UPDATE finance_entries e SET status = n.status, amount_cents = n.amount_cents, paid_at = n.paid_at, updated_at = now()
      FROM (SELECT s.source, s.source_id, CASE WHEN s.status IN ('paid','refunded') THEN s.status ELSE 'void' END AS status, s.amount_cents, s.paid_at FROM (${SOURCES_SQL}) s) n
      WHERE n.source = e.source AND n.source_id = e.source_id AND n.amount_cents > 0
        AND (n.status, n.amount_cents, n.paid_at) IS DISTINCT FROM (e.status::text, e.amount_cents, e.paid_at)`, {}, t);
  };
  return transaction ? work(transaction) : sequelize.transaction(work);
}
let running = null; let last = 0;
const FRESH_MS = process.env.NODE_ENV === "test" ? 0 : 5_000; // a tela pede vários quadros de uma vez: uma atualização serve a todos
async function fresh() {
  if (Date.now() - last < FRESH_MS) return;
  running ||= keepBook().then(() => { last = Date.now(); }).catch((e) => console.error("[finance-report] atualização falhou:", e.message)).finally(() => { running = null; });
  await running;
}
/** Conta apagada de vez: o pagamento fica (nome, valor e data), sem e-mail e sem ligação com o cadastro. */
export async function detachPartner(partnerId, transaction) {
  await sync(transaction);
  await run(`UPDATE finance_entries SET payer_email = CASE WHEN payer_partner_id = :id THEN NULL ELSE payer_email END, updated_at = now() WHERE payer_partner_id = :id`, { id: partnerId }, transaction);
}

/* ---------- filtros ---------- */

/** `adminId` nulo = visão da DeltaTV. */
const flowOf = (adminId) => (adminId
  ? "CASE WHEN e.layer = 'admin' THEN 'in' WHEN e.payer_admin_id = :adminId THEN 'out' ELSE 'network' END"
  : "CASE e.layer WHEN 'deltatv' THEN 'in' WHEN 'admin' THEN 'admins' ELSE 'network' END");
const PAYER = "COALESCE('p:' || e.payer_partner_id, 'a:' || e.payer_admin_id, 'n:' || lower(e.payer_name))";
const LOCAL = `(e.paid_at AT TIME ZONE ${TZ})`;
const viewOf = (adminId) => `(SELECT e.*, ${flowOf(adminId)} AS flow, ${PAYER} AS payer FROM finance_entries e WHERE e.status <> 'void'${adminId ? " AND e.admin_id = :adminId" : ""})`;

function where({ from, to, flow, category, method, status, payer, q }, a = "e") {
  const parts = ["TRUE"]; const params = {};
  const add = (sql, values) => { parts.push(sql); Object.assign(params, values); };
  if (from) add(`${a}.paid_at >= CAST(:from AS date)::timestamp AT TIME ZONE ${TZ}`, { from });
  if (to) add(`${a}.paid_at < (CAST(:to AS date) + 1)::timestamp AT TIME ZONE ${TZ}`, { to });
  if (flow) add(`${a}.flow = :flow`, { flow });
  if (category) add(`${a}.category = :category`, { category });
  if (method) add(`${a}.method = :method`, { method });
  if (status) add(`${a}.status = :status`, { status });
  if (payer) add(`${a}.payer = :payer`, { payer });
  if (q) add(`(${a}.payer_name ILIKE :q OR ${a}.payer_email ILIKE :q OR ${a}.receiver_name ILIKE :q OR ${a}.description ILIKE :q OR ${a}.reference ILIKE :q)`, { q: `%${q.replace(/[\\%_]/g, "\\$&")}%` });
  return { sql: parts.join(" AND "), params };
}
const PAID = "FILTER (WHERE e.status = 'paid')";
const SUM = `COALESCE(sum(e.amount_cents) ${PAID}, 0)::float8`;
const COUNT = `(count(*) ${PAID})::int`;

/* ---------- período anterior ---------- */

const DAY = 86_400_000;
const parse = (d) => new Date(`${d}T00:00:00Z`); const iso = (d) => d.toISOString().slice(0, 10);
const addMonths = (d, n) => { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1)); const end = new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 0)).getUTCDate(); x.setUTCDate(Math.min(d.getUTCDate(), end)); return x; };
/** Mês e ano comparam com o anterior; outro intervalo, com os mesmos dias antes dele. Período ainda aberto compara só os dias já passados. */
export function previousPeriod(from, to, today = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10)) {
  const a = parse(from); const b = parse(to); const last = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  const whole = a.getUTCDate() === 1 && b.getUTCDate() === last(b);
  const span = whole ? (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth() + 1 : 0;
  const partial = today >= from && today < to; const end = partial ? parse(today) : b;
  const prevFrom = span ? addMonths(a, -span) : new Date(a - (b - a) - DAY);
  const prevTo = span ? (partial ? addMonths(end, -span) : new Date(a - DAY)) : new Date(+prevFrom + (end - a));
  return { from: iso(prevFrom), to: iso(prevTo), partial };
}

/* ---------- consultas ---------- */

async function totals(adminId, period) {
  const w = where(period);
  const rows = await select(`SELECT e.flow, ${SUM} AS amount, ${COUNT} AS count, (count(DISTINCT e.payer) ${PAID})::int AS payers, COALESCE(sum(e.credits) ${PAID}, 0)::int AS credits,
      COALESCE(sum(e.amount_cents) FILTER (WHERE e.status = 'refunded'), 0)::float8 AS refunded, COALESCE(sum(e.amount_cents) FILTER (WHERE e.status = 'paid' AND e.category = 'admin_payment'), 0)::float8 AS "fromAdmins"
    FROM ${viewOf(adminId)} e WHERE ${w.sql} GROUP BY 1`, { adminId, ...w.params });
  const zero = { amount: 0, count: 0, payers: 0, credits: 0, refunded: 0, fromAdmins: 0 };
  return Object.fromEntries((adminId ? ["in", "out", "network"] : ["in", "admins", "network"]).map((f) => { const { flow: _, ...r } = rows.find((x) => x.flow === f) || zero; return [f, r]; }));
}

/** O que ainda não entrou: lido direto dos registros, porque muda a toda hora. */
async function pending(adminId) {
  const rows = await select(`SELECT e.source, e.source_id AS id, e.payer_name AS payer, e.description, e.amount_cents::float8 AS "amountCents", e.method, e.status, e.paid_at AS at FROM (${NAMED_SQL}) e
    WHERE e.status IN ('open','claimed','review') AND ${adminId ? "e.layer = 'admin' AND e.admin_id = :adminId" : "e.layer = 'deltatv'"} ORDER BY (e.status = 'open'), e.paid_at DESC LIMIT 500`, { adminId });
  const sum = (s) => rows.filter((r) => s.includes(r.status)).reduce((n, r) => n + r.amountCents, 0);
  return { count: rows.length, amount: sum(["open", "claimed"]), check: rows.filter((r) => r.status !== "open").length, reviewAmount: sum(["review"]), items: rows.slice(0, 20) };
}

export async function overview(adminId, { from, to }) {
  await fresh();
  const period = { from, to }; const previous = previousPeriod(from, to); const p = where({ from, to, flow: "in" }); const params = { adminId, ...p.params }; const V = viewOf(adminId);
  const [now, before, categories, methods, top, wait, admins] = await Promise.all([
    totals(adminId, period), totals(adminId, previous),
    select(`SELECT e.category, ${SUM} AS amount, ${COUNT} AS count, COALESCE(sum(e.credits) ${PAID}, 0)::int AS credits FROM ${V} e WHERE ${p.sql} AND e.status = 'paid' GROUP BY 1 ORDER BY 2 DESC`, params),
    select(`SELECT e.method, ${SUM} AS amount, ${COUNT} AS count FROM ${V} e WHERE ${p.sql} AND e.status = 'paid' GROUP BY 1 ORDER BY 2 DESC`, params),
    select(`SELECT e.payer AS key, (array_agg(e.payer_name ORDER BY e.paid_at DESC))[1] AS name, ${SUM} AS amount, ${COUNT} AS count, COALESCE(sum(e.credits) ${PAID}, 0)::int AS credits FROM ${V} e WHERE ${p.sql} AND e.status = 'paid' GROUP BY 1 ORDER BY 3 DESC, 2 LIMIT 6`, params),
    pending(adminId), byAdmin({ adminId, from, to }),
  ]);
  const share = admins.reduce((n, a) => n + a.share, 0);
  return {
    from, to, previous, totals: now, before, categories, methods, top, pending: wait,
    // Conta com a DeltaTV: a mesma para os dois lados. Parte = soma da regra de cada venda; saldo = tudo que já foi devido menos o que já foi pago.
    account: { share, paid: adminId ? now.out.amount : now.in.fromAdmins, balance: admins.reduce((n, a) => n + (adminId ? a.balance : Math.max(0, a.balance)), 0), rule: adminId ? admins[0]?.rule ?? null : null },
  };
}

/** Superadmin: uma linha por Admin, com o que ele recebeu da rede, a parte da DeltaTV e o que pagou. */
export async function admins({ from, to }) {
  await fresh();
  const w = where({ from, to });
  const [base, rows] = await Promise.all([byAdmin({ from, to }), select(`SELECT e.admin_id AS id, ${SUM.replace("e.status = 'paid'", "e.status = 'paid' AND e.layer = 'admin'")} AS received,
      (count(*) FILTER (WHERE e.status = 'paid' AND e.layer = 'admin'))::int AS count, (count(DISTINCT ${PAYER}) FILTER (WHERE e.status = 'paid' AND e.layer = 'admin'))::int AS payers,
      COALESCE(sum(e.amount_cents) FILTER (WHERE e.status = 'paid' AND e.payer_admin_id = e.admin_id), 0)::float8 AS paid
    FROM finance_entries e WHERE ${w.sql} AND e.admin_id IS NOT NULL GROUP BY 1`, w.params)]);
  const by = new Map(rows.map((r) => [r.id, r]));
  return base.map((a) => { const r = by.get(a.adminId); return { id: a.adminId, name: a.adminName, email: a.adminEmail, rule: a.rule, received: r?.received ?? 0, count: r?.count ?? 0, payers: r?.payers ?? 0, share: a.share, paid: r?.paid ?? 0, balance: a.balance }; })
    .sort((x, y) => y.received - x.received || y.balance - x.balance || x.name.localeCompare(y.name));
}

/** Histórico mês a mês desde o primeiro registro (até 10 anos), do mais novo para o mais antigo. */
export async function monthly(adminId) {
  await fresh();
  const [rows, shares] = await Promise.all([
    select(`SELECT to_char(${LOCAL}, 'YYYY-MM') AS month, e.flow, ${SUM} AS amount, ${COUNT} AS count, (count(DISTINCT e.payer) ${PAID})::int AS payers, COALESCE(sum(e.credits) ${PAID}, 0)::int AS credits,
        COALESCE(sum(e.amount_cents) FILTER (WHERE e.status = 'refunded'), 0)::float8 AS refunded, COALESCE(sum(e.amount_cents) FILTER (WHERE e.status = 'paid' AND e.category = 'admin_payment'), 0)::float8 AS "fromAdmins"
      FROM ${viewOf(adminId)} e GROUP BY 1, 2`, { adminId }),
    select(`SELECT to_char(s.sold_at AT TIME ZONE ${TZ}, 'YYYY-MM') AS month, sum(s.share_cents)::float8 AS share FROM admin_sales s WHERE s.status = 'active'${adminId ? " AND s.admin_user_id = :adminId" : ""} GROUP BY 1`, { adminId }),
  ]);
  const today = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 7);
  const first = [...rows.map((r) => r.month), ...shares.map((s) => s.month), today].sort()[0]; const list = [];
  for (let d = parse(`${first}-01`); list.length < 120 && iso(d).slice(0, 7) <= today; d = addMonths(d, 1)) list.push(iso(d).slice(0, 7));
  let balance = 0;
  return list.map((month) => {
    const f = (flow) => rows.find((r) => r.month === month && r.flow === flow); const i = f("in");
    const share = shares.find((s) => s.month === month)?.share ?? 0; const paid = adminId ? f("out")?.amount ?? 0 : i?.fromAdmins ?? 0;
    balance += share - paid;
    return { month, in: i?.amount ?? 0, count: i?.count ?? 0, payers: i?.payers ?? 0, credits: i?.credits ?? 0, refunded: i?.refunded ?? 0, admins: f("admins")?.amount ?? 0, network: f("network")?.amount ?? 0, share, paid, balance };
  }).reverse();
}

/* ---------- extrato ---------- */

/**
 * Uma linha por acontecimento: quem fez, o quê, para quem e quanto. Junta o dinheiro (livro financeiro) com o que foi feito só com
 * créditos: renovar o painel de uma revenda, repassar créditos e ajustes. Renovação já paga em dinheiro aparece uma vez só.
 */
const lines = (adminId) => {
  const mine = (p) => (adminId ? `${p}.owner_admin_id = :adminId` : "TRUE");
  const credit = (cols, from, cond) => `SELECT 'credit' AS kind, ${cols}, NULL::varchar AS method, NULL::varchar AS reference, 'paid' AS status, 'network' AS flow FROM ${from} WHERE ${cond}`;
  return `(
    SELECT 'money' AS kind, e.source || ':' || e.source_id AS id, e.paid_at AS at, e.payer AS from_key, e.payer_name AS from_name, e.payer_email AS from_email,
      CASE e.layer WHEN 'deltatv' THEN 'd' WHEN 'admin' THEN 'a:' || e.admin_id ELSE 'p:' || e.receiver_partner_id END AS to_key, e.receiver_name AS to_name, e.layer AS to_layer, e.admin_id AS network_id,
      e.category, e.description, e.credits, e.quantity, e.amount_cents, e.confirmed_by, (SELECT max(r.ends_at) FROM reseller_panel_renewals r WHERE e.source = 'revenda_pro' AND r.idempotency_key = e.source_id) AS until, e.method, e.reference, e.status::text, e.flow
    FROM ${viewOf(adminId)} e
    UNION ALL ${credit(`'renewal:' || r.id, r.created_at, 'p:' || a.id, a.name, a.contact_email, 'p:' || b.id, b.name, 'reseller', b.owner_admin_id, 'renew', NULL, CASE WHEN a.revenda_house THEN 0 ELSE r.months END, r.months, 0::bigint, NULL, r.ends_at`,
    "reseller_panel_renewals r JOIN partners a ON a.id = r.parent_partner_id JOIN partners b ON b.id = r.child_partner_id", `${mine("b")} AND NOT EXISTS (SELECT 1 FROM revenda_pro_orders o WHERE o.id = r.idempotency_key)`)}
    UNION ALL ${credit(`'transfer:' || t.id, t.created_at, 'p:' || a.id, a.name, a.contact_email, 'p:' || b.id, b.name, 'reseller', b.owner_admin_id, 'transfer', NULL, t.quantity, t.quantity, 0::bigint, NULL, NULL::timestamptz`,
    "revenda_credit_transfers t JOIN partners a ON a.id = t.from_partner_id JOIN partners b ON b.id = t.to_partner_id", mine("b"))}
    UNION ALL ${credit(`'adjust:' || l.id, l.created_at, NULL, COALESCE(l.actor_name, 'Administração'), NULL, 'p:' || b.id, b.name, 'reseller', b.owner_admin_id, 'adjust', l.note, l.delta::int, l.delta::int, 0::bigint, NULL, NULL::timestamptz`,
    "credit_ledger l JOIN partners b ON b.id = l.partner_id", `l.kind = 'adjust' AND ${mine("b")}`)}
  )`;
};
const LINE = `x.id, x.kind, x.at, x.from_key AS "fromKey", x.from_name AS "fromName", x.from_email AS "fromEmail", x.to_key AS "toKey", x.to_name AS "toName", x.to_layer AS "toLayer", n.name AS network, x.category, x.description,
  x.credits, x.quantity, x.amount_cents::float8 AS "amountCents", x.confirmed_by AS "confirmedBy", x.until, x.method, x.reference, x.status, x.flow, to_char(x.at AT TIME ZONE ${TZ}, 'YYYY-MM-DD') AS day`;
export const KINDS = ["money", "credit"];

/** `person`: tudo que uma conta pagou OU recebeu. */
export async function statement(adminId, { from, to, kind, flow, category, method, status, person, q, page, pageSize }) {
  await fresh();
  const parts = ["TRUE"]; const params = { adminId };
  const add = (sql, values) => { parts.push(sql); Object.assign(params, values); };
  if (from) add(`x.at >= CAST(:from AS date)::timestamp AT TIME ZONE ${TZ}`, { from });
  if (to) add(`x.at < (CAST(:to AS date) + 1)::timestamp AT TIME ZONE ${TZ}`, { to });
  for (const [k, v] of Object.entries({ kind, flow, category, method, status })) if (v) add(`x.${k} = :${k}`, { [k]: v });
  if (person) add("(x.from_key = :person OR x.to_key = :person)", { person });
  if (q) add("(x.from_name ILIKE :q OR x.from_email ILIKE :q OR x.to_name ILIKE :q OR x.description ILIKE :q OR x.reference ILIKE :q)", { q: `%${q.replace(/[\\%_]/g, "\\$&")}%` });
  const base = `FROM ${lines(adminId)} x`; const cond = `WHERE ${parts.join(" AND ")}`; const paid = (c) => `COALESCE(sum(x.amount_cents) FILTER (WHERE x.kind = 'money' AND x.status = 'paid' AND ${c}), 0)::float8`;
  const [rows, [{ total, ...totals }], days, who] = await Promise.all([
    select(`SELECT ${LINE} ${base} LEFT JOIN admin_users n ON n.id = x.network_id ${cond} ORDER BY x.at DESC, x.id LIMIT :limit OFFSET :offset`, { ...params, limit: pageSize, offset: (page - 1) * pageSize }),
    select(`SELECT count(*)::int AS total, ${paid("x.flow = 'in'")} AS "in", ${paid("x.flow = 'out'")} AS "out", ${paid("x.flow = 'admins'")} AS admins, ${paid("x.flow = 'network'")} AS network,
      ${person ? `${paid("x.from_key = :person")} AS "personPaid", ${paid("x.to_key = :person")} AS "personGot",` : ""} (count(*) FILTER (WHERE x.kind = 'money'))::int AS payments ${base} ${cond}`, params),
    // Total do dia inteiro, mesmo que a página corte o dia no meio.
    select(`SELECT to_char(x.at AT TIME ZONE ${TZ}, 'YYYY-MM-DD') AS day, ${paid("TRUE")} AS amount, (count(*) FILTER (WHERE x.kind = 'money' AND x.status = 'paid'))::int AS count ${base} ${cond} GROUP BY 1`, params),
    person ? select(`SELECT CASE WHEN x.from_key = :person THEN x.from_name ELSE x.to_name END AS name ${base} WHERE x.from_key = :person OR x.to_key = :person ORDER BY x.at DESC LIMIT 1`, params) : [],
  ]);
  const byDay = Object.fromEntries(days.map(({ day, ...d }) => [day, d]));
  return { ...paged(rows, total, { page, pageSize }), totals, days: Object.fromEntries([...new Set(rows.map((r) => r.day))].map((d) => [d, byDay[d]])), ...(person ? { person: { key: person, name: who[0]?.name ?? null } } : {}), ...(page === 1 && !person ? { pending: await pending(adminId) } : {}) };
}

/** Quem pagou no período, do maior para o menor. */
export async function payers(adminId, { page, pageSize, ...filters }) {
  await fresh();
  const w = where(filters); const params = { adminId, ...w.params };
  const group = `SELECT e.payer AS key, (array_agg(e.payer_name ORDER BY e.paid_at DESC))[1] AS name, (array_agg(e.payer_email ORDER BY e.paid_at DESC))[1] AS email,
      bool_or(e.payer_admin_id IS NOT NULL) AS admin, ${SUM} AS amount, ${COUNT} AS count, sum(e.credits)::int AS credits, array_agg(DISTINCT e.method) AS methods, array_agg(DISTINCT e.category) AS categories, max(e.paid_at) AS "lastAt"
    FROM ${viewOf(adminId)} e WHERE ${w.sql} AND e.status = 'paid' GROUP BY 1`;
  const [rows, [t]] = await Promise.all([
    select(`${group} ORDER BY amount DESC, name LIMIT :limit OFFSET :offset`, { ...params, limit: pageSize, offset: (page - 1) * pageSize }),
    select(`SELECT count(*)::int AS total, COALESCE(sum(g.amount), 0)::float8 AS amount FROM (${group}) g`, params),
  ]);
  return { ...paged(rows, t.total, { page, pageSize }), totals: { amount: t.amount } };
}

/** Créditos de cada conta: o que comprou (com o valor pago), recebeu, repassou, usou, e o saldo de hoje. */
export async function credits(adminId, { from, to, q, page, pageSize }) {
  await fresh();
  const w = where({ from, to }); const l = where({ from, to }, "l"); const ledger = l.sql.replaceAll("l.paid_at", "l.created_at");
  const params = { adminId, ...w.params, ...(q ? { q: `%${q.replace(/[\\%_]/g, "\\$&")}%` } : {}) };
  const k = (kinds, sign = "") => `COALESCE(sum(${sign}l.delta) FILTER (WHERE l.kind IN (${kinds.map((x) => `'${x}'`).join(",")})), 0)::int`;
  const list = `SELECT p.id, p.name, p.contact_email AS email, own.name AS network, up.name AS upline, p.status = 'deleted' AS deleted, COALESCE(b.credits, 0) AS bought, COALESCE(b.amount, 0) AS "boughtCents",
      COALESCE(m.received, 0) AS received, COALESCE(m.passed, 0) AS passed, COALESCE(m.used, 0) AS used, COALESCE(m.adjusted, 0) AS adjusted, COALESCE(w.balance, 0)::int AS balance
    FROM partners p LEFT JOIN credit_wallets w ON w.partner_id = p.id LEFT JOIN admin_users own ON own.id = p.owner_admin_id LEFT JOIN partners up ON up.id = p.parent_partner_id
    LEFT JOIN (SELECT e.payer_partner_id AS id, sum(e.credits)::int AS credits, sum(e.amount_cents)::float8 AS amount FROM finance_entries e WHERE e.status = 'paid' AND e.category = 'credits' AND ${w.sql} GROUP BY 1) b ON b.id = p.id
    LEFT JOIN (SELECT l.partner_id AS id, ${k(["topup", "transfer_in", "network_buy", "commission_credit"])} AS received, ${k(["transfer_out", "network_sale", "commission_debit"], "-")} AS passed, ${k(["panel_renewal", "purchase"], "-")} AS used, ${k(["adjust"])} AS adjusted
      FROM credit_ledger l WHERE ${ledger} GROUP BY 1) m ON m.id = p.id
    WHERE ${adminId ? "p.owner_admin_id = :adminId" : "TRUE"} AND (b.id IS NOT NULL OR m.id IS NOT NULL OR COALESCE(w.balance, 0) > 0)${q ? " AND (p.name ILIKE :q OR p.contact_email ILIKE :q)" : ""}`;
  const [rows, [t]] = await Promise.all([
    select(`SELECT * FROM (${list}) c ORDER BY c."boughtCents" DESC, c.received DESC, c.balance DESC, c.name LIMIT :limit OFFSET :offset`, { ...params, limit: pageSize, offset: (page - 1) * pageSize }),
    select(`SELECT count(*)::int AS total, COALESCE(sum(bought),0)::int AS bought, COALESCE(sum("boughtCents"),0)::float8 AS "boughtCents", COALESCE(sum(passed),0)::int AS passed, COALESCE(sum(used),0)::int AS used, COALESCE(sum(adjusted),0)::int AS adjusted, COALESCE(sum(balance),0)::int AS balance FROM (${list}) c`, params),
  ]);
  const { total, ...sums } = t;
  return { ...paged(rows, total, { page, pageSize }), totals: sums };
}

/** Rotina do servidor: mantém o livro em dia mesmo sem ninguém abrir a tela. */
export async function keepBook() { await syncSales(); await sync(); }
