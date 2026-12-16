import crypto from "node:crypto";
import { QueryTypes } from "sequelize";
import { env } from "../../config/env.js";
import { sequelize, AdminUser } from "../../db/models/index.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { encryptSecret, decryptSecret } from "../../shared/crypto.js";
import { paged } from "../../shared/pagination.js";
import { creditMove } from "../credits/credit-ledger.js";
import { createMercadoPago } from "../pix/providers/mercadopago.js";
import { buildPixPayload, normalizePixKey, txidOf } from "../distribution/gateways/brcode.js";
import { createInfinitePay, normalizeHandle, HANDLE_RE } from "../distribution/gateways/infinitepay.js";
import * as pix from "../pix/pix.service.js";
import { adminHasNetworkPermission, normalizeNetworkLimits, normalizeNetworkPermissions } from "../admin-workspaces/permissions.js";
import { getPanelSettings } from "./settings.service.js";

/**
 * Tudo que é "de uma rede" no Revenda Pro: link de convite, forma de recebimento e pedidos de crédito.
 * Cada rede recebe na própria conta. A rede da DeltaTV (ownerAdminId nulo) usa por padrão o Pix da plataforma.
 */
export const DELTATV_NETWORK = "00000000-0000-0000-0000-000000000000";
export const networkIdOf = (ownerAdminId) => ownerAdminId || DELTATV_NETWORK;
const MAX_OPEN_ORDERS = 5;
const CHECK_INTERVAL_MS = 4_000;

const select = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
const execute = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.RAW });
const rowOf = async (networkId, transaction) => (await select(`SELECT * FROM revenda_pro_networks WHERE network_id=:id`, { id: networkId }, transaction))[0];
const ensureRow = (networkId, transaction) => execute(`INSERT INTO revenda_pro_networks(network_id) VALUES(:id) ON CONFLICT DO NOTHING`, { id: networkId }, transaction);

/** Dono da rede, se ela pode receber cadastros pelo link. */
export async function networkOwner(networkId) {
  if (networkId === DELTATV_NETWORK) return { name: "DeltaTV", ownerAdminId: null, limits: {} };
  const admin = await AdminUser.findByPk(networkId);
  const allowed = admin?.role === "admin" && admin.status === "active" && !admin.deletedAt &&
    adminHasNetworkPermission({ role: "admin", delegatedPermissions: normalizeNetworkPermissions(admin.delegatedPermissions) }, "network:resellers:write");
  return allowed ? { name: admin.name, ownerAdminId: admin.id, limits: normalizeNetworkLimits(admin.networkLimits) } : null;
}

/* ---------- Link de convite da rede ---------- */

const linkFor = (token) => (token ? `${env.revendaProUrl}/#cadastro?convite=${token}` : null);
export const networkByToken = async (token) =>
  (await select(`SELECT network_id FROM revenda_pro_networks WHERE invite_token=:token`, { token }))[0]?.network_id ?? null;

/** Cria o link, ou troca por um novo (o anterior para de funcionar). */
export async function createInvite(networkId, actor) {
  const token = `rv_${crypto.randomBytes(24).toString("base64url")}`;
  await sequelize.transaction(async (transaction) => {
    await ensureRow(networkId, transaction);
    await execute(`UPDATE revenda_pro_networks SET invite_token=:token, updated_at=now() WHERE network_id=:id`, { token, id: networkId }, transaction);
    await audit({ actor, action: "revenda.network.invite.create", entityType: "revenda_network", entityId: networkId, transaction });
  });
  return { url: linkFor(token) };
}
export async function removeInvite(networkId, actor) {
  await sequelize.transaction(async (transaction) => {
    await execute(`UPDATE revenda_pro_networks SET invite_token=NULL, updated_at=now() WHERE network_id=:id`, { id: networkId }, transaction);
    await audit({ actor, action: "revenda.network.invite.remove", entityType: "revenda_network", entityId: networkId, transaction });
  });
  return { url: null };
}

/* ---------- Forma de recebimento ---------- */

/** Método em uso e se ele está pronto para vender créditos. */
async function paymentOf(networkId) {
  const row = await rowOf(networkId);
  const method = row?.payment_method ?? (networkId === DELTATV_NETWORK ? "platform" : null);
  const ready = method === "platform" ? await pix.pixEnabled()
    : method === "pix_key" ? Boolean(row.pix_key) : method === "mercadopago" ? Boolean(row.mp_token_enc)
    : method === "infinitepay" ? Boolean(row.ip_handle) : false;
  return { row, method, ready: Boolean(ready) };
}
export const paymentReady = async (ownerAdminId) => (await paymentOf(networkIdOf(ownerAdminId))).ready;
export const networkContact = async (ownerAdminId) => (await rowOf(networkIdOf(ownerAdminId)))?.contact ?? "";

/** Dados da tela "Convite e recebimento" do admin. O Access Token nunca volta. */
export async function networkSettings(networkId) {
  const [{ row, method, ready }, settings, platformPix] = await Promise.all([paymentOf(networkId), getPanelSettings(), pix.pixEnabled()]);
  return {
    inviteUrl: linkFor(row?.invite_token), trialDays: settings.trialDays, trialLimit: settings.trialClientLimit, priceCents: settings.priceCents,
    platformAvailable: networkId === DELTATV_NETWORK && platformPix,
    payment: {
      method, ready, contact: row?.contact ?? "", pixKeyType: row?.pix_key_type ?? "cpf_cnpj", pixKey: row?.pix_key ?? "",
      pixName: row?.pix_name ?? "", pixCity: row?.pix_city ?? "", mercadoPagoConfigured: Boolean(row?.mp_token_enc),
      infinitePayHandle: row?.ip_handle ?? "", infinitePayKeyConfigured: Boolean(row?.ip_key_enc),
    },
  };
}

async function testMercadoPagoToken(token) {
  let response;
  try {
    response = await globalThis.fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(12_000) });
  } catch { throw new AppError(502, "GATEWAY_UNAVAILABLE", "Não foi possível conectar ao Mercado Pago. Tente novamente."); }
  if (!response.ok) throw new AppError(422, "GATEWAY_TEST_FAILED", "O Mercado Pago recusou o Access Token. Copie o token de produção da sua conta.");
}

export async function savePayment(networkId, input, actor) {
  const current = await rowOf(networkId);
  const patch = { method: input.method, contact: input.contact ?? current?.contact ?? null };
  if (input.method === "platform" && networkId !== DELTATV_NETWORK) throw new AppError(403, "DELTATV_ONLY", "O Pix da plataforma é exclusivo da DeltaTV.");
  if (input.method === "pix_key") {
    patch.keyType = input.pixKeyType;
    patch.key = normalizePixKey(input.pixKeyType, input.pixKey);
    if (!patch.key) throw new AppError(422, "INVALID_PIX_KEY", "Chave Pix inválida para o tipo escolhido.");
    patch.name = input.pixName; patch.city = input.pixCity;
  }
  if (input.method === "mercadopago") {
    if (input.accessToken) { await testMercadoPagoToken(input.accessToken); patch.token = encryptSecret(input.accessToken); }
    else if (!current?.mp_token_enc) throw new AppError(422, "TOKEN_REQUIRED", "Informe o Access Token do Mercado Pago.");
  }
  if (input.method === "infinitepay") {
    patch.handle = normalizeHandle(input.handle);
    if (!HANDLE_RE.test(patch.handle)) throw new AppError(422, "INVALID_HANDLE", "Informe a sua InfiniteTag (o nome de usuário da InfinitePay).");
    if (input.apiKey) patch.ipKey = encryptSecret(input.apiKey);
    // A chave pertence à conta do handle: trocando a conta, a chave antiga não serve.
    else if (current?.ip_handle && current.ip_handle !== patch.handle) patch.dropKey = true;
  }
  await sequelize.transaction(async (transaction) => {
    await ensureRow(networkId, transaction);
    await execute(`UPDATE revenda_pro_networks SET payment_method=:method, contact=:contact,
        pix_key_type=COALESCE(:keyType,pix_key_type), pix_key=COALESCE(:key,pix_key), pix_name=COALESCE(:name,pix_name),
        pix_city=COALESCE(:city,pix_city), mp_token_enc=COALESCE(:token,mp_token_enc), ip_handle=COALESCE(:handle,ip_handle),
        ip_key_enc=CASE WHEN :dropKey THEN NULL ELSE COALESCE(:ipKey,ip_key_enc) END, updated_at=now() WHERE network_id=:id`,
    { id: networkId, method: patch.method, contact: patch.contact, keyType: patch.keyType ?? null, key: patch.key ?? null,
      name: patch.name ?? null, city: patch.city ?? null, token: patch.token ?? null,
      handle: patch.handle ?? null, ipKey: patch.ipKey ?? null, dropKey: Boolean(patch.dropKey) }, transaction);
    await audit({ actor, action: "revenda.network.payment.save", entityType: "revenda_network", entityId: networkId, metadata: { method: input.method }, transaction });
  });
  return networkSettings(networkId);
}

/* ---------- Pedidos de crédito ---------- */

const view = (o, extra = {}) => ({
  id: o.id, method: o.method, status: o.status, credits: o.credits, amountCents: o.amount_cents,
  qrCode: ["pending", "claimed"].includes(o.status) ? o.qr_code : null,
  qrCodeBase64: ["pending", "claimed"].includes(o.status) ? o.qr_base64 : null,
  payUrl: ["pending", "claimed"].includes(o.status) ? o.pay_url : null,
  expiresAt: o.expires_at, createdAt: o.created_at, paidAt: o.paid_at, note: o.note, ...extra,
});
const orderById = async (id) => (await select(`SELECT * FROM revenda_pro_orders WHERE id=:id`, { id }))[0];

/** O Master pede N créditos; o valor é sempre preço do painel × N, calculado aqui. */
export async function createOrder({ partner, user, actor, credits }) {
  if (partner.distributionRole !== "master") throw new AppError(403, "MASTER_REQUIRED", "Somente Revenda Master compra créditos.");
  if (["cancelled", "blocked"].includes(partner.status)) throw new AppError(409, "INVALID_STATE", "Este cadastro não pode fazer pagamentos.");
  const networkId = networkIdOf(partner.ownerAdminId);
  const { row, method, ready } = await paymentOf(networkId);
  if (!ready) throw new AppError(422, "PAYMENT_NOT_CONFIGURED", "A compra de créditos ainda não foi configurada na sua rede. Fale com o suporte.");
  if (method === "platform") return { ...pix.chargeView(await pix.createCreditCharge({ partner, user, actor, credits })), method, credits };

  const amount = (await getPanelSettings()).priceCents * credits;
  const open = await select(`SELECT * FROM revenda_pro_orders WHERE partner_id=:partner AND status IN ('pending','claimed')
    AND (expires_at IS NULL OR expires_at > now()) ORDER BY created_at DESC`, { partner: partner.id });
  const same = open.find((o) => o.method === method && o.amount_cents === amount && o.credits === credits);
  if (same) return view(same, payee(row, same)); // duplo clique ou tela reaberta: mesmo Pix
  if (open.length >= MAX_OPEN_ORDERS) throw new AppError(429, "TOO_MANY_PENDING", "Você já tem vários pedidos aguardando pagamento.");

  const id = crypto.randomUUID();
  const order = { id, network: networkId, partner: partner.id, credits, amount, method, qr: null, qrImage: null, ref: null, token: null, expires: null,
    payUrl: null, handle: null, ipKey: null };
  if (method === "pix_key") {
    order.qr = buildPixPayload({ key: row.pix_key, name: row.pix_name, city: row.pix_city, amountCents: amount, txid: txidOf(id) });
  } else if (method === "infinitepay") {
    const apiKey = row.ip_key_enc ? decryptSecret(row.ip_key_enc) : null;
    const expiresAt = new Date(Date.now() + 24 * 3_600_000);
    const { url } = await createInfinitePay({ handle: row.ip_handle, apiKey }).createLink({
      orderNsu: id, amountCents: amount, description: `${credits} crédito(s) Revenda Pro`, validUntil: expiresAt, singlePayment: true,
      redirectUrl: `${env.revendaProUrl}/?pedido=${id}`,
      webhookUrl: `${env.publicBaseUrl}/api/v1/webhooks/revenda-pro/infinitepay/${id}`,
    });
    Object.assign(order, { payUrl: url, handle: row.ip_handle, ipKey: row.ip_key_enc, expires: expiresAt });
  } else {
    const email = user?.email || partner.contactEmail;
    const expiresAt = new Date(Date.now() + env.pixExpirationMinutes * 60_000);
    const hook = new URL(env.publicBaseUrl);
    const charge = await createMercadoPago({ accessToken: decryptSecret(row.mp_token_enc) }).createCharge({
      id, amountCents: amount, description: `${credits} crédito(s) Revenda Pro - ${partner.name}`, expiresAt,
      payer: { email, name: partner.name },
      notificationUrl: /^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(hook.hostname) ? undefined : `${env.publicBaseUrl}/api/v1/webhooks/revenda-pro/mercadopago/${id}`,
    });
    Object.assign(order, { qr: charge.qrCode, qrImage: charge.qrCodeBase64, ref: charge.providerRef, token: row.mp_token_enc, expires: charge.expiresAt ?? expiresAt });
  }
  await execute(`INSERT INTO revenda_pro_orders(id,network_id,partner_id,credits,amount_cents,method,qr_code,qr_base64,provider_ref,mp_token_enc,expires_at,pay_url,ip_handle,ip_key_enc)
    VALUES(:id,:network,:partner,:credits,:amount,:method,:qr,:qrImage,:ref,:token,:expires,:payUrl,:handle,:ipKey)`, order);
  await audit({ actor, action: "revenda.order.create", entityType: "revenda_order", entityId: id, metadata: { credits, amountCents: amount, method } });
  return view(await orderById(id), payee(row, { method }));
}

const payee = (row, order) => (order.method === "pix_key" ? { payeeName: row?.pix_name ?? null, pixKey: row?.pix_key ?? null } : {});

/** Libera os créditos uma única vez. */
async function settle(id, { actor, decidedBy = null, from }) {
  return sequelize.transaction(async (transaction) => {
    const [o] = await select(`SELECT * FROM revenda_pro_orders WHERE id=:id FOR UPDATE`, { id }, transaction);
    if (!o) throw notFound("Pedido");
    if (o.status === "paid") return o;
    if (!from.includes(o.status)) throw new AppError(409, "INVALID_STATE", "Este pedido não pode mais ser confirmado.");
    await creditMove(transaction, { partnerId: o.partner_id, delta: o.credits, kind: "topup", rateCents: Math.round(o.amount_cents / o.credits),
      note: `Compra de crédito (pedido ${o.id.slice(0, 8)})`, actor: { id: null, name: actor?.name ?? "Admin" } });
    await execute(`UPDATE revenda_pro_orders SET status='paid', paid_at=now(), decided_by=:by WHERE id=:id`, { id, by: decidedBy }, transaction);
    await audit({ actor, action: "revenda.order.paid", entityType: "revenda_order", entityId: id,
      metadata: { partnerId: o.partner_id, credits: o.credits, amountCents: o.amount_cents, method: o.method }, transaction });
    return { ...o, status: "paid" };
  });
}

/** Mercado Pago: a confirmação vem sempre da consulta à API com o token da rede (nunca do que chega no webhook). */
export async function refreshOrder(order) {
  if (order.method !== "mercadopago" || order.status === "paid") return order;
  if (order.checked_at && Date.now() - new Date(order.checked_at).getTime() < CHECK_INTERVAL_MS) return order;
  await execute(`UPDATE revenda_pro_orders SET checked_at=now() WHERE id=:id`, { id: order.id });
  try {
    const info = await createMercadoPago({ accessToken: decryptSecret(order.mp_token_enc) }).getPayment(order.provider_ref);
    if (info.status === "paid" && info.externalReference === order.id && info.amountCents === order.amount_cents) {
      await settle(order.id, { actor: { type: "system", id: null, name: "Pix" }, from: ["pending", "expired", "cancelled"] });
    } else if (info.status === "cancelled") {
      await execute(`UPDATE revenda_pro_orders SET status='expired' WHERE id=:id AND status='pending'`, { id: order.id });
    }
  } catch (error) {
    if (!(error instanceof AppError)) throw error; // provedor fora do ar: tenta de novo depois
  }
  return orderById(order.id);
}

export async function webhookOrder(id) {
  const order = await orderById(id);
  if (order) await refreshOrder(order);
}

/**
 * InfinitePay: os identificadores chegam no webhook ou no retorno ao painel (não têm assinatura);
 * quem prova o pagamento é a consulta /payment_check com o handle da rede.
 */
export async function verifyInfinitePay(id, { transactionNsu, slug }) {
  const order = await orderById(id);
  if (!order || order.method !== "infinitepay" || order.status === "paid") return;
  const check = await createInfinitePay({ handle: order.ip_handle, apiKey: order.ip_key_enc ? decryptSecret(order.ip_key_enc) : null })
    .paymentCheck({ orderNsu: order.id, transactionNsu, slug });
  if (check.paid && check.amountCents === order.amount_cents) {
    await settle(order.id, { actor: { type: "system", id: null, name: "InfinitePay" }, from: ["pending", "claimed", "expired", "cancelled", "rejected"] });
  }
}

/** Pedido do próprio Master (ou cobrança do Pix da plataforma). */
export async function getCharge(partnerId, id) {
  const order = await orderById(id);
  if (!order) return { ...pix.chargeView(await pix.getChargeFor({ partnerId, id })), method: "platform" };
  if (order.partner_id !== partnerId) throw notFound("Pedido");
  const current = await refreshOrder(order);
  return view(current, payee(await rowOf(current.network_id), current));
}

export async function recentOrders(partnerId) {
  const rows = await select(`SELECT * FROM revenda_pro_orders WHERE partner_id=:partner AND status<>'paid'
    AND created_at > now() - interval '7 days' ORDER BY created_at DESC LIMIT 5`, { partner: partnerId });
  return rows.filter((o) => o.status === "rejected" || (["pending", "claimed"].includes(o.status) && (!o.expires_at || new Date(o.expires_at) > new Date()))).map((o) => view(o));
}

/** Pix na chave: o Master avisa que pagou e o pedido sobe para o admin conferir. */
export async function claimOrder(partnerId, id) {
  const order = await orderById(id);
  if (!order || order.partner_id !== partnerId || order.method !== "pix_key") throw notFound("Pedido");
  await execute(`UPDATE revenda_pro_orders SET status='claimed' WHERE id=:id AND status='pending'`, { id });
  return getCharge(partnerId, id);
}

export async function listOrders(networkId, { page, pageSize }) {
  const where = `FROM revenda_pro_orders o JOIN partners p ON p.id=o.partner_id WHERE o.network_id=:network`;
  const [rows, [{ total }], [{ waiting }]] = await Promise.all([
    select(`SELECT o.*, p.name AS partner_name, p.contact_email AS partner_email ${where}
      ORDER BY (o.status='claimed') DESC, o.created_at DESC LIMIT :limit OFFSET :offset`,
    { network: networkId, limit: pageSize, offset: (page - 1) * pageSize }),
    select(`SELECT count(*)::int AS total ${where}`, { network: networkId }),
    select(`SELECT count(*)::int AS waiting ${where} AND o.status='claimed'`, { network: networkId }),
  ]);
  const result = paged(rows.map((o) => view(o, { partnerName: o.partner_name, partnerEmail: o.partner_email, qrCode: null, qrCodeBase64: null })), total, { page, pageSize });
  return { ...result, meta: { ...result.meta, waiting } };
}

async function ownOrder(networkId, id) {
  const order = await orderById(id);
  if (!order || order.network_id !== networkId) throw notFound("Pedido");
  if (order.method === "mercadopago") throw new AppError(409, "AUTOMATIC_ORDER", "Pedidos do Mercado Pago são confirmados sozinhos.");
  return order;
}
export async function confirmOrder(networkId, id, actor) {
  await ownOrder(networkId, id);
  return view(await settle(id, { actor, decidedBy: actor?.id ?? null, from: ["pending", "claimed", "rejected"] }));
}
export async function rejectOrder(networkId, id, reason, actor) {
  await ownOrder(networkId, id);
  const [changed] = await select(`UPDATE revenda_pro_orders SET status='rejected', note=:reason, decided_by=:by
    WHERE id=:id AND status IN ('pending','claimed') RETURNING *`, { id, reason, by: actor?.id ?? null });
  const row = Array.isArray(changed) ? changed[0] : changed;
  if (!row) throw new AppError(409, "INVALID_STATE", "Este pedido não está aguardando pagamento.");
  await audit({ actor, action: "revenda.order.reject", entityType: "revenda_order", entityId: id, metadata: { reason } });
  return view(row);
}
