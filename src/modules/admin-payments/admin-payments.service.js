import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/models/index.js";
import { env } from "../../config/env.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { paged } from "../../shared/pagination.js";
import { broadcastChange } from "../../realtime/socket.js";
import { getProvider, pixEnabled, runtimePixConfig, webhookUrlFor } from "../pix/providers/index.js";

/**
 * Pagamentos dos Admins à DeltaTV.
 *
 * O Admin escolhe o valor e o sistema gera o Pix na conta da PLATAFORMA (a mesma do Pix já configurado). Quem confirma
 * é sempre o provedor: o webhook só avisa; o servidor consulta o pagamento e confere referência e valor.
 * Cada acontecimento vira uma linha em admin_payment_events, na mesma transação da mudança de estado.
 */
export const MIN_CENTS = 100; // R$ 1,00
export const MAX_CENTS = 10_000_000; // R$ 100.000,00 por Pix
const MAX_PENDING = 5;
const REUSE_MIN_REMAINING_MS = 3 * 60_000;
const CHECK_INTERVAL_MS = 4_000;
const SYSTEM = { type: "system", id: null, name: "Pix" };
export const STATUSES = ["pending", "paid", "expired", "failed", "review", "refunded"];

// QR vencido aparece como expirado mesmo antes de o provedor confirmar (se o dinheiro cair depois, vira "pago").
const STATUS_SQL = "CASE WHEN p.status = 'pending' AND p.expires_at <= now() THEN 'expired' ELSE p.status END";
const COLUMNS = `p.id, p.admin_user_id AS "adminId", p.admin_name AS "adminName", p.admin_email AS "adminEmail",
  p.amount_cents AS "amountCents", p.note, ${STATUS_SQL} AS status, p.status AS "rawStatus", p.provider, p.provider_ref AS "providerRef",
  p.qr_code AS "qrCode", p.qr_code_base64 AS "qrCodeBase64", p.expires_at AS "expiresAt", p.paid_at AS "paidAt",
  p.paid_amount_cents AS "paidAmountCents", p.error, p.last_checked_at AS "lastCheckedAt", p.created_at AS "createdAt"`;

const select = (sql, replacements = {}, transaction) => sequelize.query(sql, { type: QueryTypes.SELECT, replacements, transaction });
const run = (sql, replacements = {}, transaction) => sequelize.query(sql, { replacements, transaction });
const brl = (cents) => (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

async function load(id, { transaction, lock = false } = {}) {
  const [row] = await select(`SELECT ${COLUMNS} FROM admin_payments p WHERE p.id = :id${lock ? " FOR UPDATE" : ""}`, { id }, transaction);
  return row ?? null;
}

const addEvent = (paymentId, kind, amountCents, { detail = null, actor = SYSTEM } = {}, transaction) => run(
  `INSERT INTO admin_payment_events (payment_id, kind, amount_cents, detail, actor_name) VALUES (:paymentId, :kind, :amountCents, :detail, :name)`,
  { paymentId, kind, amountCents, detail: detail ? String(detail).slice(0, 500) : null, name: String(actor?.name || "Sistema").slice(0, 160) }, transaction);

/** O que a tela recebe. O QR só vai enquanto pode ser pago; dados do provedor só para o superadmin. */
export function view(p, { superadmin = false } = {}) {
  const open = p.status === "pending";
  return {
    id: p.id, amountCents: p.amountCents, note: p.note, status: p.status,
    qrCode: open ? p.qrCode : null, qrCodeBase64: open ? p.qrCodeBase64 : null,
    expiresAt: p.expiresAt, paidAt: p.paidAt, paidAmountCents: p.paidAmountCents, createdAt: p.createdAt,
    ...(superadmin ? { adminId: p.adminId, adminName: p.adminName, adminEmail: p.adminEmail, provider: p.provider, providerRef: p.providerRef, error: p.error } : {}),
  };
}

export async function config() {
  return { enabled: await pixEnabled(), minCents: MIN_CENTS, maxCents: MAX_CENTS, expirationMinutes: env.pixExpirationMinutes };
}

/* ---------- criação ---------- */

export async function create({ user, actor, amountCents, note }) {
  if (!Number.isInteger(amountCents) || amountCents < MIN_CENTS || amountCents > MAX_CENTS)
    throw new AppError(422, "INVALID_AMOUNT", `Informe um valor entre ${brl(MIN_CENTS)} e ${brl(MAX_CENTS)}.`);
  const provider = await getProvider();
  const cleanNote = note?.trim() || null;
  const expiresAt = new Date(Date.now() + env.pixExpirationMinutes * 60_000);

  // Trava por Admin: clique duplo ou duas abas não geram dois Pix iguais.
  const opened = await sequelize.transaction(async (t) => {
    await run("SELECT id FROM admin_users WHERE id = :id FOR UPDATE", { id: user.id }, t);
    const pending = await select(`SELECT ${COLUMNS} FROM admin_payments p
      WHERE p.admin_user_id = :id AND p.status = 'pending' AND p.expires_at > now() ORDER BY p.created_at DESC`, { id: user.id }, t);
    const same = pending.find((p) => p.provider === provider.name && p.amountCents === amountCents && p.note === cleanNote
      && new Date(p.expiresAt).getTime() - Date.now() > REUSE_MIN_REMAINING_MS);
    if (same?.qrCode) return { reuse: same };
    if (same) throw new AppError(409, "PIX_CREATING", "Este Pix já está sendo gerado. Aguarde alguns segundos e atualize a tela.");
    if (pending.length >= MAX_PENDING)
      throw new AppError(429, "TOO_MANY_PENDING", "Você já tem vários Pix aguardando pagamento. Pague um deles ou espere expirarem.");
    const [row] = await select(`INSERT INTO admin_payments (admin_user_id, admin_name, admin_email, amount_cents, note, provider, expires_at)
      VALUES (:id, :name, :email, :amountCents, :note, :provider, :expiresAt) RETURNING id`, {
      id: user.id, name: String(user.name || user.email || "Admin").slice(0, 160), email: user.email ?? null,
      amountCents, note: cleanNote, provider: provider.name, expiresAt,
    }, t);
    await addEvent(row.id, "created", amountCents, { detail: cleanNote, actor }, t);
    return { id: row.id };
  });
  if (opened.reuse) return view(opened.reuse);

  try {
    const r = await provider.createCharge({
      id: opened.id, amountCents, description: `Pagamento DeltaTV - ${user.name || user.email}`, expiresAt,
      payer: { email: user.email, name: user.name }, notificationUrl: webhookUrlFor(provider.name),
    });
    await run(`UPDATE admin_payments SET provider_ref = :ref, qr_code = :qr, qr_code_base64 = :img, expires_at = :expiresAt, updated_at = now() WHERE id = :id`,
      { id: opened.id, ref: r.providerRef, qr: r.qrCode, img: r.qrCodeBase64 ?? null, expiresAt: r.expiresAt ?? expiresAt });
  } catch (e) {
    await sequelize.transaction(async (t) => {
      await run("UPDATE admin_payments SET status = 'failed', error = :error, updated_at = now() WHERE id = :id AND status = 'pending'", { id: opened.id, error: String(e.message).slice(0, 500) }, t);
      await addEvent(opened.id, "failed", amountCents, { detail: "O Pix não pôde ser gerado." }, t);
    }).catch((err) => console.error("[admin-payments] falha ao registrar erro:", err.message));
    throw e;
  }
  await audit({ actor, action: "admin_payment.create", entityType: "admin_payment", entityId: opened.id, metadata: { amountCents } });
  return view(await load(opened.id));
}

/* ---------- confirmação ---------- */

/** Aplica o que o PROVEDOR informou. Idempotente: webhook, tela e conferência automática podem chegar juntos. */
export async function applyProviderState(id, info, actor = SYSTEM) {
  const changed = await sequelize.transaction(async (t) => {
    const p = await load(id, { transaction: t, lock: true });
    if (!p) return null;
    // O pagamento precisa ser deste Pix: referência externa e id do provedor.
    if (info.externalReference !== p.id || (p.providerRef && String(info.providerRef) !== p.providerRef)) {
      console.error(`[admin-payments] pagamento ${info.providerRef} não corresponde a ${p.id}; ignorado`);
      return null;
    }
    const set = async (status, kind, amount, detail, extra = {}) => {
      await run(`UPDATE admin_payments SET status = :status, paid_at = COALESCE(:paidAt, paid_at), paid_amount_cents = COALESCE(:paid, paid_amount_cents),
        provider_ref = COALESCE(provider_ref, :ref), error = :error, updated_at = now() WHERE id = :id`,
      { id, status, paidAt: extra.paidAt ?? null, paid: extra.paid ?? null, ref: String(info.providerRef), error: extra.error ?? null }, t);
      await addEvent(id, kind, amount, { detail, actor: SYSTEM }, t);
      await audit({ actor, action: `admin_payment.${kind}`, entityType: "admin_payment", entityId: id, metadata: { adminId: p.adminId, amountCents: amount }, transaction: t });
      return { status, adminId: p.adminId };
    };
    if (info.status === "paid" && ["pending", "expired", "failed"].includes(p.rawStatus)) {
      const paidAt = info.paidAt ?? new Date();
      const wrong = info.amountCents !== p.amountCents ? `Valor pago (${brl(info.amountCents)}) diferente do Pix gerado (${brl(p.amountCents)}).`
        : info.currency && info.currency !== "BRL" ? `Moeda inesperada: ${info.currency}.` : null;
      return wrong ? set("review", "review", info.amountCents, wrong, { paidAt, paid: info.amountCents, error: wrong })
        : set("paid", "paid", info.amountCents, null, { paidAt, paid: info.amountCents });
    }
    if (info.status === "cancelled" && p.rawStatus === "pending") return set("expired", "expired", p.amountCents, "O Pix venceu sem pagamento.");
    if (info.status === "refunded" && p.rawStatus !== "refunded")
      return set("refunded", "refunded", p.paidAmountCents ?? info.amountCents, "Valor devolvido pelo provedor.", { paidAt: info.paidAt ?? null, paid: p.paidAmountCents ?? info.amountCents });
    return null;
  });
  if (changed?.adminId) { // avisa a tela do Admin sem esperar a próxima consulta
    try { broadcastChange({ ownerAdminId: changed.adminId, topic: "workspace" }); } catch { /* aviso é só conveniência */ }
  }
  return load(id);
}

/** Webhook do Pix da plataforma: chamado quando a referência não é de uma cobrança de parceiro. null = também não é daqui. */
export async function applyNotification(providerName, info, actor) {
  const p = await load(info.externalReference);
  if (!p || p.provider !== providerName) return null;
  return applyProviderState(p.id, info, actor);
}

async function refresh(p, { force = false } = {}) {
  const settled = !["pending", "expired"].includes(p.rawStatus);
  const recent = p.lastCheckedAt && Date.now() - new Date(p.lastCheckedAt).getTime() < CHECK_INTERVAL_MS;
  if (!p.providerRef || (!force && (settled || recent)) || (await runtimePixConfig()).provider !== p.provider) return p;
  try {
    await run("UPDATE admin_payments SET last_checked_at = now() WHERE id = :id", { id: p.id });
    return await applyProviderState(p.id, await (await getProvider()).getPayment(p.providerRef));
  } catch (e) {
    if (!(e instanceof AppError) || force) throw e;
    console.error(`[admin-payments] consulta de ${p.id} falhou: ${e.code}`); // provedor fora do ar: segue com o estado local
    return p;
  }
}

/** Conferência automática (junto do job do Pix, a cada 2 min): webhooks perdidos, vencimentos e devoluções recentes. */
export async function reconcile({ limit = 50 } = {}) {
  const provider = (await runtimePixConfig()).provider;
  if (!provider) return { checked: 0, paid: 0 };
  const rows = await select(`SELECT ${COLUMNS} FROM admin_payments p WHERE p.provider = :provider AND p.provider_ref IS NOT NULL AND (
      p.status = 'pending'
      OR (p.status = 'expired' AND p.created_at > now() - interval '7 days' AND (p.last_checked_at IS NULL OR p.last_checked_at < now() - interval '1 hour'))
      OR (p.status IN ('paid','review') AND p.paid_at > now() - interval '30 days' AND (p.last_checked_at IS NULL OR p.last_checked_at < now() - interval '12 hours')))
    ORDER BY (p.status = 'pending') DESC, p.last_checked_at ASC NULLS FIRST LIMIT :limit`, { provider, limit });
  let paid = 0;
  for (const p of rows) {
    try {
      const after = await refresh(p, { force: true });
      if (after?.rawStatus === "paid" && p.rawStatus !== "paid") paid++;
    } catch (e) { console.error(`[admin-payments] conferência de ${p.id}: ${e.code ?? e.message}`); }
  }
  // Servidor parado no meio da geração: sem código do provedor não há o que pagar.
  const stuck = await select(`UPDATE admin_payments SET status = 'failed', error = 'Pix não gerado.', updated_at = now()
    WHERE status = 'pending' AND provider_ref IS NULL AND expires_at <= now() RETURNING id, amount_cents AS "amountCents"`);
  for (const s of stuck) await addEvent(s.id, "failed", s.amountCents, { detail: "O Pix não pôde ser gerado." });
  return { checked: rows.length, paid };
}

/* ---------- consultas ---------- */

function filterOf({ adminId, status, from, to }, dateColumn = "p.created_at") {
  const parts = ["TRUE"]; const params = {};
  if (adminId) { parts.push("p.admin_user_id = :adminId"); params.adminId = adminId; }
  if (status) { parts.push(`${STATUS_SQL} = :status`); params.status = status; }
  if (from) { parts.push(`${dateColumn} >= (:from::date)::timestamp AT TIME ZONE 'America/Sao_Paulo'`); params.from = from; }
  if (to) { parts.push(`${dateColumn} < (:to::date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo'`); params.to = to; }
  return { where: parts.join(" AND "), params };
}

const TOTALS = `COALESCE(sum(p.paid_amount_cents) FILTER (WHERE p.status = 'paid'),0)::bigint AS paid,
  count(*) FILTER (WHERE p.status = 'paid')::int AS "paidCount",
  COALESCE(sum(p.amount_cents) FILTER (WHERE p.status = 'pending' AND p.expires_at > now()),0)::bigint AS pending,
  COALESCE(sum(p.paid_amount_cents) FILTER (WHERE p.status = 'refunded'),0)::bigint AS refunded,
  count(*) FILTER (WHERE p.status = 'review')::int AS "reviewCount", max(p.paid_at) FILTER (WHERE p.status = 'paid') AS "lastPaidAt"`;
const totalsView = (r) => ({ ...r, paid: Number(r.paid), pending: Number(r.pending), refunded: Number(r.refunded) });

export async function list(filters, { page, pageSize }, { superadmin = false } = {}) {
  const { where, params } = filterOf(filters);
  const [rows, [totals]] = await Promise.all([
    select(`SELECT ${COLUMNS} FROM admin_payments p WHERE ${where} ORDER BY p.created_at DESC, p.id LIMIT :limit OFFSET :offset`, { ...params, limit: pageSize, offset: (page - 1) * pageSize }),
    select(`SELECT count(*)::int AS total, ${TOTALS} FROM admin_payments p WHERE ${where}`, params),
  ]);
  const { total, ...sums } = totals;
  // Na lista não vai o QR: ele é grande e só interessa ao abrir o Pix.
  return { ...paged(rows.map((p) => ({ ...view(p, { superadmin }), qrCode: null, qrCodeBase64: null })), total, { page, pageSize }), totals: totalsView(sums) };
}

/** Extrato: todos os acontecimentos, do mais novo para o mais antigo. */
export async function movements(filters, { page, pageSize }, { superadmin = false } = {}) {
  const { where, params } = filterOf(filters, "e.created_at");
  const from = `FROM admin_payment_events e JOIN admin_payments p ON p.id = e.payment_id WHERE ${where}`;
  const [rows, [{ total }]] = await Promise.all([
    select(`SELECT e.id::text AS id, e.payment_id AS "paymentId", e.kind, e.amount_cents AS "amountCents", e.detail, e.actor_name AS "actorName", e.created_at AS "createdAt"
      ${superadmin ? ', p.admin_name AS "adminName", p.provider_ref AS "providerRef"' : ""} ${from} ORDER BY e.id DESC LIMIT :limit OFFSET :offset`, { ...params, limit: pageSize, offset: (page - 1) * pageSize }),
    select(`SELECT count(*)::int AS total ${from}`, params),
  ]);
  return paged(rows, total, { page, pageSize });
}

export async function byAdmin() {
  const rows = await select(`SELECT u.id AS "adminId", u.name AS "adminName", u.email AS "adminEmail", ${TOTALS}
    FROM admin_users u LEFT JOIN admin_payments p ON p.admin_user_id = u.id
    WHERE u.role = 'admin' AND (u.deleted_at IS NULL OR p.id IS NOT NULL) GROUP BY u.id ORDER BY paid DESC, u.name`);
  return rows.map(totalsView);
}

export async function getOwn(id, adminId) {
  const p = await load(id);
  if (!p || p.adminId !== adminId) throw notFound("Pagamento"); // de outro Admin => 404
  return view(await refresh(p));
}

export async function check(id, actor) {
  const p = await load(id);
  if (!p) throw notFound("Pagamento");
  if (!p.providerRef) throw new AppError(409, "NO_PROVIDER_REF", "Este Pix não chegou a ser gerado no provedor.");
  if ((await runtimePixConfig()).provider !== p.provider) throw new AppError(409, "PIX_PROVIDER_MISMATCH", "O provedor de Pix configurado agora não é o deste pagamento.");
  await audit({ actor, action: "admin_payment.check", entityType: "admin_payment", entityId: id });
  return view(await refresh(p, { force: true }), { superadmin: true });
}

/** Valor recebido diferente do Pix: o superadmin confere e aceita o valor que realmente entrou. */
export async function resolve(id, { note }, actor) {
  await sequelize.transaction(async (t) => {
    const p = await load(id, { transaction: t, lock: true });
    if (!p) throw notFound("Pagamento");
    if (p.rawStatus !== "review") throw new AppError(409, "NOT_IN_REVIEW", "Só pagamentos em conferência podem ser aceitos.");
    await run("UPDATE admin_payments SET status = 'paid', error = NULL, updated_at = now() WHERE id = :id", { id }, t);
    await addEvent(id, "resolved", p.paidAmountCents, { detail: note, actor }, t);
    await audit({ actor, action: "admin_payment.resolved", entityType: "admin_payment", entityId: id, metadata: { note, amountCents: p.paidAmountCents }, transaction: t });
  });
  return view(await load(id), { superadmin: true });
}

/** Só com PIX_PROVIDER=mock (desenvolvimento). */
export async function simulate(id, actor) {
  const provider = await getProvider();
  if (provider.name !== "mock") throw new AppError(404, "NOT_FOUND", "Rota não encontrada.");
  const p = await load(id);
  if (!p) throw notFound("Pagamento");
  provider.simulate(p.providerRef, "paid");
  return view(await applyProviderState(id, await provider.getPayment(p.providerRef), actor), { superadmin: true });
}
