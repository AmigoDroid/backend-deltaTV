import crypto from "node:crypto";
import { QueryTypes } from "sequelize";
import { env } from "../../config/env.js";
import { sequelize, AdminUser, Partner } from "../../db/models/index.js";
import { alertLater, credits as nCredits, day, money, months as nMonths } from "../notifications/alerts.service.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { encryptSecret, decryptSecret } from "../../shared/crypto.js";
import { paged } from "../../shared/pagination.js";
import { creditMove } from "../credits/credit-ledger.js";
import { createMercadoPago } from "../pix/providers/mercadopago.js";
import { buildPixPayload, normalizePixKey, txidOf } from "../distribution/gateways/brcode.js";
import { createInfinitePay, normalizeHandle, HANDLE_RE } from "../distribution/gateways/infinitepay.js";
import * as pix from "../pix/pix.service.js";
import { normalizeNetworkLimits } from "../admin-workspaces/permissions.js";
import { getPanelSettings } from "./settings.service.js";
import { applyExtra, quoteExtra } from "./extra-panel.service.js";
import { applyEmergency, emergencyOf, hasUpline, lockTree, requireEmergency, tellEmergency, tryUpline } from "./emergency.service.js";
import { creditTable } from "./credit-price.service.js";
import { isHouse, canManageNetwork, renewalEnd, feeFor, isTopAccount, unitPriceOf, canBuyCredits } from "./panel.policy.js";
import { creditBalanceOf } from "../credits/credit-ledger.js";
import { clearMirrorAuth } from "../mirror/mirror.cache.js";
import { appRenewAddon } from "../whatsapp/app-renew.service.js";
import { clearContractAccessCache } from "../access/access.service.js";

/**
 * Link de convite, formas de recebimento e pedidos de pagamento do Revenda Pro.
 *
 * A escada: cada conta paga QUEM ESTÁ LOGO ACIMA e recebe na própria conta.
 *  - topo da rede (sem Master acima) paga o admin, ou a DeltaTV (ownerAdminId nulo, que usa por padrão o Pix da plataforma);
 *  - quem tem um Master acima paga esse Master, e o que recebe sai do saldo de créditos dele.
 * Um "recebedor" é a rede (id do admin / DELTATV_NETWORK) ou uma conta Master (id do partner).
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
  // Todo Admin ativo tem a própria rede no Revenda Pro.
  const allowed = admin?.role === "admin" && admin.status === "active" && !admin.deletedAt;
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
/** A rede (Admin ou DeltaTV) tem uma forma de recebimento pronta? */
export const networkPaymentReady = async (networkId) => (await paymentOf(networkId)).ready;
export const receiverContact = async (receiverId) => (await rowOf(receiverId))?.contact ?? "";

/** Quem esta conta paga, e se ele já pode receber por aqui. */
export async function payeeOf(partner) {
  if (!partner.parentPartnerId) {
    const networkId = networkIdOf(partner.ownerAdminId);
    const payment = await paymentOf(networkId);
    const owner = partner.ownerAdminId ? await AdminUser.findByPk(partner.ownerAdminId, { attributes: ["name"] }) : null;
    return { ...payment, seller: null, name: owner?.name ?? "DeltaTV", phone: null };
  }
  const seller = await Partner.findByPk(partner.parentPartnerId);
  if (isHouse(seller)) {
    // Quem está abaixo de uma conta própria paga pelos meios de pagamento da DeltaTV (a rede, não a revenda).
    const networkId = networkIdOf(partner.ownerAdminId);
    const owner = partner.ownerAdminId ? await AdminUser.findByPk(partner.ownerAdminId, { attributes: ["name"] }) : null;
    return { ...(await paymentOf(networkId)), seller: null, name: owner?.name ?? "DeltaTV", phone: null };
  }
  const payment = await paymentOf(seller.id);
  const canSell = seller.distributionRole === "master" && seller.status === "active" && canManageNetwork(seller);
  return { ...payment, ready: payment.ready && canSell, seller, name: seller.name, phone: seller.contactPhone };
}

/** Recebimento cadastrado. O Access Token e as chaves nunca voltam. */
export async function paymentSettings(receiverId) {
  const { row, method, ready } = await paymentOf(receiverId);
  return {
    method, ready, contact: row?.contact ?? "", pixKeyType: row?.pix_key_type ?? "cpf_cnpj", pixKey: row?.pix_key ?? "",
    pixName: row?.pix_name ?? "", pixCity: row?.pix_city ?? "", mercadoPagoConfigured: Boolean(row?.mp_token_enc),
    infinitePayHandle: row?.ip_handle ?? "", infinitePayKeyConfigured: Boolean(row?.ip_key_enc),
  };
}

/** Dados da tela "Convite e recebimento" do admin. */
export async function networkSettings(networkId) {
  const [row, payment, settings, platformPix] = await Promise.all([rowOf(networkId), paymentSettings(networkId), getPanelSettings(networkId === DELTATV_NETWORK ? null : networkId), pix.pixEnabled()]);
  return {
    inviteUrl: linkFor(row?.invite_token), trialDays: settings.trialDays, trialLimit: settings.trialClientLimit, priceCents: settings.priceCents, masterFeeCents: settings.masterFeeCents,
    platformAvailable: networkId === DELTATV_NETWORK && platformPix, payment,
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
  return paymentSettings(networkId);
}

/** Conta de recebimento gravada na rede, ainda criptografada: só para o servidor comparar ou copiar (receiving.service.js). */
export const paymentRow = rowOf;

/** Faz a rede pagar na mesma conta dos clientes finais. Recebe os segredos já criptografados; o contato não muda. */
export async function useAccount(networkId, { method, tokenEnc = null, handle = null, ipKeyEnc = null }, actor) {
  await sequelize.transaction(async (transaction) => {
    await ensureRow(networkId, transaction);
    await execute(method === "mercadopago"
      ? `UPDATE revenda_pro_networks SET payment_method='mercadopago', mp_token_enc=:tokenEnc, updated_at=now() WHERE network_id=:id`
      : `UPDATE revenda_pro_networks SET payment_method='infinitepay', ip_handle=:handle, ip_key_enc=:ipKeyEnc, updated_at=now() WHERE network_id=:id`,
    { id: networkId, tokenEnc, handle, ipKeyEnc }, transaction);
    await audit({ actor, action: "revenda.network.payment.save", entityType: "revenda_network", entityId: networkId, metadata: { method, shared: true }, transaction });
  });
}

/** A rede para de pagar pela conta conectada. Pedidos já abertos guardam a própria cópia e ainda são confirmados. */
export async function dropAccount(networkId, actor) {
  await sequelize.transaction(async (transaction) => {
    await execute(`UPDATE revenda_pro_networks SET mp_token_enc = CASE WHEN payment_method='mercadopago' THEN NULL ELSE mp_token_enc END,
        ip_handle = CASE WHEN payment_method='infinitepay' THEN NULL ELSE ip_handle END, ip_key_enc = CASE WHEN payment_method='infinitepay' THEN NULL ELSE ip_key_enc END,
        payment_method = NULL, updated_at=now() WHERE network_id=:id AND payment_method IN ('mercadopago','infinitepay')`, { id: networkId }, transaction);
    await audit({ actor, action: "revenda.network.payment.remove", entityType: "revenda_network", entityId: networkId, transaction });
  });
}

/* ---------- Pedidos de crédito ---------- */

const OPEN = ["pending", "claimed"];
const view = (o, extra = {}) => ({
  id: o.id, kind: o.kind, method: o.method, status: o.status, credits: o.credits, amountCents: o.amount_cents,
  qrCode: OPEN.includes(o.status) ? o.qr_code : null,
  qrCodeBase64: OPEN.includes(o.status) ? o.qr_base64 : null,
  payUrl: OPEN.includes(o.status) ? o.pay_url : null,
  expiresAt: o.expires_at, createdAt: o.created_at, paidAt: o.paid_at, note: o.note, ...extra,
});
const orderById = async (id) => (await select(`SELECT * FROM revenda_pro_orders WHERE id=:id`, { id }))[0];
const receiverOfOrder = (order) => order.seller_partner_id ?? order.network_id;

/**
 * Master pede N créditos; revenda pede N meses do próprio painel. O valor é sempre preço do painel × N, calculado aqui,
 * e o dinheiro vai para quem está logo acima.
 */
export async function createOrder({ partner, user, actor, credits, kind: wanted }) {
  if (["cancelled", "blocked"].includes(partner.status)) throw new AppError(409, "INVALID_STATE", "Este cadastro não pode fazer pagamentos.");
  if (isHouse(partner)) throw new AppError(422, "HOUSE_ACCOUNT", "Esta é uma conta própria da DeltaTV: não paga mensalidade nem compra créditos.");
  if (wanted === "emergency") return createEmergencyOrder({ partner, user, actor, months: credits });
  const top = isTopAccount(partner), buys = canBuyCredits(partner);
  if (wanted === "monthly" && !top) throw new AppError(422, "MONTHLY_NOT_AVAILABLE", "A mensalidade é cobrada só do Master principal.");
  // Para o Master principal, `credits` é a quantidade de meses quando o pedido é de mensalidade.
  // Quem está abaixo escolhe: comprar créditos (para a própria rede) ou pagar o próprio painel a quem está acima.
  if (wanted === "credits" && !buys) throw new AppError(403, "MASTER_REQUIRED", "Esta conta ainda não compra créditos. Pague primeiro o seu painel.");
  const kind = top ? (wanted === "monthly" || !buys ? "monthly" : "credits") : wanted === "renewal" || !buys ? "renewal" : "credits";
  if (kind === "monthly" && credits > 36) throw new AppError(422, "VALIDATION_ERROR", "Pague no máximo 36 meses por vez.");
  if (kind === "renewal" && credits > 36) throw new AppError(422, "VALIDATION_ERROR", "Renove no máximo 36 meses por vez.");
  const settings = await getPanelSettings(partner.ownerAdminId);
  if (kind === "credits" && credits < settings.minCredits)
    throw new AppError(422, "MIN_CREDITS", `A compra mínima é de ${settings.minCredits} créditos.`);
  if (kind === "renewal") await tryUpline(partner);
  const { row, method, ready, seller, name } = await payeeOf(partner);
  if (!ready) throw new AppError(422, "PAYMENT_NOT_CONFIGURED", `${seller ? name : "Sua rede"} ainda não recebe por aqui. Fale com quem está acima de você.`);
  if (method === "platform") {
    const charge = kind !== "credits"
      ? await pix.createPanelCharge({ partner, user, actor, months: credits })
      : await pix.createCreditCharge({ partner, user, actor, credits });
    return { ...pix.chargeView(charge), method, kind, credits };
  }
  if (seller && (await creditBalanceOf(seller.id)) < credits)
    throw new AppError(422, "SELLER_NO_CREDIT", `${name} não tem créditos suficientes agora. Avise para comprar e tente de novo.`);

  // Faixas por quantidade valem só na compra de créditos; mensalidade e renovação do painel têm valor fixo por mês.
  // Mensalidade (própria renovação do painel) e crédito têm valores diferentes: o painel paga a mensalidade; o crédito é para a rede.
  const unit = kind === "credits" ? unitPriceOf(await creditTable(partner, settings), credits)
    : feeFor(partner, settings) + (await appRenewAddon(partner)).addonCents; // renovação pelo app (só soma no Master principal)
  const label = `${kind === "credits" ? `${credits} crédito(s)` : kind === "monthly" ? `Mensalidade (${credits} mês(es))` : `${credits} mês(es) de painel`} Revenda Pro`;
  return placeOrder({ partner, user, actor, row, method, seller, kind, credits, amount: unit * credits, label });
}

/** Renovação emergencial: a mensalidade vai direto para a rede (Admin ou DeltaTV); se virou rotina, a conta também sai de baixo da revenda. */
async function createEmergencyOrder({ partner, user, actor, months }) {
  if (months > 36) throw new AppError(422, "VALIDATION_ERROR", "Renove no máximo 36 meses por vez.");
  const emergency = await requireEmergency(partner, months);
  const { row, method, ready } = await paymentOf(networkIdOf(partner.ownerAdminId));
  if (!ready) throw new AppError(422, "PAYMENT_NOT_CONFIGURED", "A sua rede ainda não configurou como receber. Fale com o suporte.");
  if (method === "platform") return { ...pix.chargeView(await pix.createPanelCharge({ partner, user, actor, months, emergency })), method, kind: "monthly", credits: months, emergency: true };
  const unit = feeFor(partner, await getPanelSettings(partner.ownerAdminId));
  return placeOrder({ partner, user, actor, row, method, seller: null, kind: "monthly", credits: months, amount: unit * months, label: `Mensalidade (${months} mês(es)) Revenda Pro`, extra: { emergency } });
}

/** O que a tela mostra. O botão aparece sempre, com cadeado enquanto `available` for falso; null = esta conta já paga direto à rede. */
export async function emergencyView(partner) {
  if (!(await hasUpline(partner))) return null;
  const e = await emergencyOf(partner);
  if (!e) return { blocked: false, available: false };
  const { sellerId: _id, ...view } = e;
  const networkId = networkIdOf(partner.ownerAdminId);
  const [payment, owner, settings] = await Promise.all([paymentOf(networkId), networkOwner(networkId), getPanelSettings(partner.ownerAdminId)]);
  return { blocked: true, ...view, ready: payment.ready, payTo: owner?.name ?? "DeltaTV", monthlyFeeCents: feeFor(partner, settings) };
}

/** Painel IPTV extra: vai direto para a rede (Admin ou DeltaTV), nunca para o Master acima, em qualquer degrau. */
export async function createExtraPanelOrder({ partner, user, actor, panelId, months }) {
  if (["cancelled", "blocked"].includes(partner.status)) throw new AppError(409, "INVALID_STATE", "Este cadastro não pode fazer pagamentos.");
  const due = await quoteExtra(partner.id, panelId, months);
  const { row, method, ready } = await paymentOf(networkIdOf(partner.ownerAdminId));
  if (!ready) throw new AppError(422, "PAYMENT_NOT_CONFIGURED", "A sua rede ainda não configurou como receber. Fale com o suporte.");
  const extra = { panelId, panelUntil: due.until };
  if (method === "platform") return { ...pix.chargeView(await pix.createExtraPanelCharge({ partner, user, actor, months, amountCents: due.amountCents, unitCents: due.unitCents, name: due.name, ...extra })), method, kind: "panel_extra", credits: months };
  return placeOrder({ partner, user, actor, row, method, seller: null, kind: "panel_extra", credits: months, amount: due.amountCents, label: `Painel IPTV extra (${months} mês(es)) Revenda Pro`, extra });
}

/** Abre a cobrança no meio de pagamento de quem recebe e guarda o pedido. */
async function placeOrder({ partner, user, actor, row, method, seller, kind, credits, amount, label, extra = {} }) {
  const open = await select(`SELECT * FROM revenda_pro_orders WHERE partner_id=:partner AND status IN ('pending','claimed')
    AND (expires_at IS NULL OR expires_at > now()) ORDER BY created_at DESC`, { partner: partner.id });
  const receiver = seller?.id ?? networkIdOf(partner.ownerAdminId);
  const same = open.find((o) => o.method === method && o.kind === kind && o.amount_cents === amount && o.credits === credits && receiverOfOrder(o) === receiver && (o.panel_id ?? null) === (extra.panelId ?? null) && (o.emergency?.from ?? null) === (extra.emergency?.from ?? null)
    && (!extra.panelUntil || new Date(o.panel_until).getTime() === extra.panelUntil.getTime()));
  if (same) return view(same, payee(row, same)); // duplo clique ou tela reaberta: mesmo pedido
  if (open.length >= MAX_OPEN_ORDERS) throw new AppError(429, "TOO_MANY_PENDING", "Você já tem vários pedidos aguardando pagamento.");

  const id = crypto.randomUUID();
  const order = { id, network: networkIdOf(partner.ownerAdminId), seller: seller?.id ?? null, kind, partner: partner.id, credits, amount, method,
    qr: null, qrImage: null, ref: null, token: null, expires: null, payUrl: null, handle: null, ipKey: null, panelId: extra.panelId ?? null, panelUntil: extra.panelUntil ?? null, emergency: extra.emergency ? JSON.stringify(extra.emergency) : null };
  if (method === "pix_key") {
    order.qr = buildPixPayload({ key: row.pix_key, name: row.pix_name, city: row.pix_city, amountCents: amount, txid: txidOf(id) });
  } else if (method === "infinitepay") {
    const apiKey = row.ip_key_enc ? decryptSecret(row.ip_key_enc) : null;
    const expiresAt = new Date(Date.now() + 24 * 3_600_000);
    const { url } = await createInfinitePay({ handle: row.ip_handle, apiKey }).createLink({
      orderNsu: id, amountCents: amount, description: label, validUntil: expiresAt, singlePayment: true,
      redirectUrl: `${env.revendaProUrl}/?pedido=${id}`,
      webhookUrl: `${env.publicBaseUrl}/api/v1/webhooks/revenda-pro/infinitepay/${id}`,
    });
    Object.assign(order, { payUrl: url, handle: row.ip_handle, ipKey: row.ip_key_enc, expires: expiresAt });
  } else {
    const email = user?.email || partner.contactEmail;
    const expiresAt = new Date(Date.now() + env.pixExpirationMinutes * 60_000);
    const hook = new URL(env.publicBaseUrl);
    const charge = await createMercadoPago({ accessToken: decryptSecret(row.mp_token_enc) }).createCharge({
      id, amountCents: amount, description: `${label} - ${partner.name}`, expiresAt,
      payer: { email, name: partner.name },
      notificationUrl: /^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(hook.hostname) ? undefined : `${env.publicBaseUrl}/api/v1/webhooks/revenda-pro/mercadopago/${id}`,
    });
    Object.assign(order, { qr: charge.qrCode, qrImage: charge.qrCodeBase64, ref: charge.providerRef, token: row.mp_token_enc, expires: charge.expiresAt ?? expiresAt });
  }
  await execute(`INSERT INTO revenda_pro_orders(id,network_id,seller_partner_id,kind,partner_id,credits,amount_cents,method,qr_code,qr_base64,provider_ref,mp_token_enc,expires_at,pay_url,ip_handle,ip_key_enc,panel_id,panel_until,emergency)
    VALUES(:id,:network,:seller,:kind,:partner,:credits,:amount,:method,:qr,:qrImage,:ref,:token,:expires,:payUrl,:handle,:ipKey,:panelId,:panelUntil,CAST(:emergency AS jsonb))`, order);
  await audit({ actor, action: "revenda.order.create", entityType: "revenda_order", entityId: id, metadata: { credits, kind, sellerId: order.seller, amountCents: amount, method } });
  return view(await orderById(id), payee(row, { method }));
}

const payee = (row, order) => (order.method === "pix_key" ? { payeeName: row?.pix_name ?? null, pixKey: row?.pix_key ?? null } : {});

const AUTOMATIC = ["pending", "claimed", "waiting", "expired", "cancelled", "rejected"];

/**
 * Entrega o que foi pago, uma única vez.
 * Venda do admin/DeltaTV cria os créditos; venda de um Master tira do saldo dele. Se o dinheiro já entrou sozinho
 * (`automatic`) e o Master está sem saldo, o pedido fica "waiting" e é entregue quando ele tiver créditos.
 */
async function settle(id, { actor, decidedBy = null, from, automatic = false }) {
  const emergency = Boolean((await orderById(id))?.emergency);
  const result = await sequelize.transaction(async (transaction) => {
    if (emergency) await lockTree(transaction);
    const [o] = await select(`SELECT * FROM revenda_pro_orders WHERE id=:id FOR UPDATE`, { id }, transaction);
    if (!o) throw notFound("Pedido");
    if (o.status === "paid") return o;
    if (!from.includes(o.status)) throw new AppError(409, "INVALID_STATE", "Este pedido não pode mais ser confirmado.");
    if (!automatic) {
      const [gone] = await select(`SELECT 1 FROM partners WHERE id=:id AND status='deleted'`, { id: o.partner_id }, transaction);
      if (gone) throw new AppError(409, "BUYER_DELETED", "A conta que fez este pedido foi excluída. Recuse o pedido ou peça ao suporte para restaurar a conta.");
    }
    const by = { id: null, name: actor?.name ?? "Admin" };
    const code = o.id.slice(0, 8);
    let note = null;
    if (o.kind === "panel_extra") {
      const done = await applyExtra(transaction, { partnerId: o.partner_id, panelId: o.panel_id, months: o.credits, until: o.panel_until });
      if (!done) note = "O painel extra foi removido antes de o pagamento cair. Combine com a revenda.";
      o.panel = done;
    } else if (o.kind === "monthly" || (o.kind === "renewal" && !o.seller_partner_id)) {
      const buyer = await Partner.findByPk(o.partner_id, { transaction, lock: transaction.LOCK.UPDATE });
      const settings = await getPanelSettings(buyer.ownerAdminId, transaction);
      o.done = await applyEmergency(transaction, buyer, o.emergency, actor);
      await buyer.update({ endsAt: renewalEnd(buyer, o.credits), panelPlan: "paid", panelGraceDays: settings.graceDays, deviceLimit: null }, { transaction });
    } else if (!o.seller_partner_id) {
      await creditMove(transaction, { partnerId: o.partner_id, delta: o.credits, kind: "topup", rateCents: Math.round(o.amount_cents / o.credits),
        note: `Compra de crédito (pedido ${code})`, actor: by });
    } else {
      // Trava as duas contas sempre na mesma ordem.
      const locked = await Partner.findAll({ where: { id: [o.seller_partner_id, o.partner_id].sort() }, order: [["id", "ASC"]], transaction, lock: transaction.LOCK.UPDATE });
      const seller = locked.find((p) => p.id === o.seller_partner_id), buyer = locked.find((p) => p.id === o.partner_id);
      const [wallet] = await select(`SELECT balance FROM credit_wallets WHERE partner_id=:seller FOR UPDATE`, { seller: seller.id }, transaction);
      if (Number(wallet?.balance ?? 0) < o.credits) {
        if (!automatic) throw new AppError(409, "INSUFFICIENT_CREDIT", "Você não tem créditos suficientes. Compre com quem está acima e confirme de novo.");
        await execute(`UPDATE revenda_pro_orders SET status='waiting', paid_at=COALESCE(paid_at,now()) WHERE id=:id`, { id }, transaction);
        return { ...o, status: "waiting" };
      }
      if (o.kind === "renewal") {
        await creditMove(transaction, { partnerId: seller.id, delta: -o.credits, kind: "panel_renewal", months: o.credits, quantity: 1,
          note: `Renovação paga de ${buyer.name} (pedido ${code})`, actor: by });
        const settings = await getPanelSettings(buyer.ownerAdminId, transaction);
        const endsAt = renewalEnd(buyer, o.credits);
        await buyer.update({ endsAt, panelPlan: "paid", panelGraceDays: settings.graceDays, deviceLimit: null }, { transaction });
        await execute(`INSERT INTO reseller_panel_renewals(parent_partner_id,child_partner_id,months,ends_at,idempotency_key,actor_user_id)
          VALUES(:parent,:child,:months,:endsAt,:key,NULL)`, { parent: seller.id, child: buyer.id, months: o.credits, endsAt, key: o.id }, transaction);
      } else {
        await creditMove(transaction, { partnerId: seller.id, delta: -o.credits, kind: "transfer_out", quantity: o.credits, note: `Venda para ${buyer.name} (pedido ${code})`, actor: by });
        await creditMove(transaction, { partnerId: buyer.id, delta: o.credits, kind: "transfer_in", quantity: o.credits, note: `Compra de ${seller.name} (pedido ${code})`, actor: by });
      }
    }
    await execute(`UPDATE revenda_pro_orders SET status='paid', paid_at=COALESCE(paid_at,now()), decided_by=:by, note=COALESCE(:note,note) WHERE id=:id`, { id, by: decidedBy, note }, transaction);
    await audit({ actor, action: "revenda.order.paid", entityType: "revenda_order", entityId: id,
      metadata: { partnerId: o.partner_id, sellerId: o.seller_partner_id, kind: o.kind, credits: o.credits, amountCents: o.amount_cents, method: o.method }, transaction });
    return { ...o, status: "paid" };
  });
  if (result.status === "paid") { clearMirrorAuth(); clearContractAccessCache(); } // clientes voltam na hora
  if (result.done) tellEmergency(result.partner_id, result.done, { ref: result.id, months: result.credits }).catch(() => {});
  else orderAlerts(result).catch(() => {});
  return result;
}

const orderWhat = (o) => (o.kind === "panel_extra" ? `painel extra (${nMonths(o.credits)})` : o.kind === "credits" ? nCredits(o.credits) : o.kind === "monthly" ? `mensalidade (${nMonths(o.credits)})` : `${nMonths(o.credits)} de painel`);

/** Sino: quem pagou vê a confirmação; quem vendeu (Master acima) vê o dinheiro que entrou. Uma vez por pedido. */
async function orderAlerts(o) {
  if (!["paid", "waiting"].includes(o.status)) return;
  const [buyer, seller] = await Promise.all([
    Partner.findByPk(o.partner_id, { attributes: ["id", "name", "endsAt"] }),
    o.seller_partner_id ? Partner.findByPk(o.seller_partner_id, { attributes: ["id", "name"] }) : null,
  ]);
  const code = o.id.slice(0, 8);
  if (o.status === "waiting") {
    alertLater(o.partner_id, { kind: "payment", severity: "info", link: "#/creditos", key: `order-waiting:${o.id}`,
      title: "Pagamento recebido, aguardando entrega",
      message: `O seu pagamento de ${money(o.amount_cents)} (${orderWhat(o)}) foi recebido. A entrega acontece assim que ${seller?.name || "a revenda acima"} tiver créditos.` });
    if (seller) alertLater(seller.id, { kind: "payment", severity: "warning", link: "#/creditos", key: `order-waiting:${o.id}`,
      title: "Pagamento recebido: falta crédito para entregar",
      message: `${buyer?.name || "Uma revenda"} pagou ${money(o.amount_cents)} (${orderWhat(o)}), mas você não tem créditos suficientes. Compre créditos: a entrega é feita sozinha.` });
    return;
  }
  if (o.kind === "panel_extra") {
    alertLater(o.partner_id, { kind: "payment", severity: "success", link: "#/paineis", key: `order-paid:${o.id}`, title: "Pagamento confirmado: painel extra",
      message: `Recebemos ${money(o.amount_cents)} (pedido ${code}). ${o.panel ? `O painel “${o.panel.name}” está liberado até ${day(o.panel.until)}.` : "O painel já tinha sido removido: fale com o suporte da sua rede."}` });
    return;
  }
  const renewal = o.kind !== "credits";
  alertLater(o.partner_id, { kind: "payment", severity: "success", link: renewal ? "#/painel" : "#/creditos", key: `order-paid:${o.id}`,
    title: renewal ? "Pagamento confirmado: painel renovado" : `Pagamento confirmado: ${nCredits(o.credits)}`,
    message: renewal
      ? `Recebemos ${money(o.amount_cents)} (pedido ${code}). O seu painel foi renovado por ${nMonths(o.credits)}${buyer?.endsAt ? `, até ${day(buyer.endsAt)}` : ""}.`
      : `Recebemos ${money(o.amount_cents)} (pedido ${code}). ${nCredits(o.credits)} já ${Number(o.credits) === 1 ? "está" : "estão"} na sua conta.` });
  if (seller) alertLater(seller.id, { kind: "payment", severity: "success", link: "#/recebimentos", key: `order-paid:${o.id}`,
    title: `Pagamento recebido de ${buyer?.name || "uma revenda"}`,
    message: `${buyer?.name || "Uma revenda"} pagou ${money(o.amount_cents)} (${orderWhat(o)}). Já foi entregue.` });
}

/** Pedidos já pagos que esperavam o vendedor ter saldo. */
async function release(order) {
  if (order.status !== "waiting") return order;
  await settle(order.id, { actor: { type: "system", id: null, name: "Sistema" }, from: ["waiting"], automatic: true });
  return orderById(order.id);
}

/** Mercado Pago: a confirmação vem sempre da consulta à API com o token do recebedor (nunca do que chega no webhook). */
export async function refreshOrder(order) {
  if (order.status === "waiting") return release(order);
  if (order.method !== "mercadopago" || order.status === "paid") return order;
  if (order.checked_at && Date.now() - new Date(order.checked_at).getTime() < CHECK_INTERVAL_MS) return order;
  await execute(`UPDATE revenda_pro_orders SET checked_at=now() WHERE id=:id`, { id: order.id });
  try {
    const info = await createMercadoPago({ accessToken: decryptSecret(order.mp_token_enc) }).getPayment(order.provider_ref);
    if (info.status === "paid" && info.externalReference === order.id && info.amountCents === order.amount_cents) {
      await settle(order.id, { actor: { type: "system", id: null, name: "Pix" }, from: AUTOMATIC, automatic: true });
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
 * A cada 2 minutos: o aviso do provedor pode se perder e ninguém abrir a tela de novo.
 *  - pago, esperando saldo: entrega assim que quem vendeu tiver crédito;
 *  - Mercado Pago: pergunta pelo pagamento; InfinitePay: só dá para perguntar depois que o aviso trouxe os identificadores.
 */
let reconciling = false;
export async function reconcileOrders({ limit = 40 } = {}) {
  const out = { checked: 0, paid: 0 };
  if (reconciling) return out;
  reconciling = true;
  try {
    const rows = [...await select(`SELECT o.* FROM revenda_pro_orders o JOIN credit_wallets w ON w.partner_id=o.seller_partner_id
        WHERE o.status='waiting' AND w.balance >= o.credits ORDER BY o.created_at LIMIT :limit`, { limit }),
      ...await select(`SELECT * FROM revenda_pro_orders WHERE status='pending' AND provider_ref IS NOT NULL AND method IN ('mercadopago','infinitepay')
        AND created_at > now() - interval '3 days' AND (checked_at IS NULL OR checked_at < now() - interval '90 seconds')
        ORDER BY checked_at NULLS FIRST, created_at LIMIT :limit`, { limit })];
    for (const order of rows) {
      out.checked += 1;
      try {
        if (order.method === "infinitepay" && order.status === "pending") {
          await execute(`UPDATE revenda_pro_orders SET checked_at=now() WHERE id=:id`, { id: order.id });
          const [transactionNsu, slug] = order.provider_ref.split("|");
          if (slug) await verifyInfinitePay(order.id, { transactionNsu, slug });
        } else await refreshOrder(order);
        if ((await orderById(order.id))?.status === "paid") out.paid += 1;
      } catch (error) { console.warn(`[revenda-pro] pedido ${order.id}: ${error.message}`); }
    }
  } finally { reconciling = false; }
  return out;
}

/** Aviso da InfinitePay: guarda os identificadores antes de conferir. Se a conferência falhar agora, a rotina tenta de novo. */
export async function infinitePayNotice(id, { transactionNsu, slug }) {
  await execute(`UPDATE revenda_pro_orders SET provider_ref=:ref WHERE id=:id AND method='infinitepay' AND status='pending'`, { id, ref: `${transactionNsu}|${slug}` })
    .catch((e) => console.warn(`[revenda-pro] pedido ${id}: ${e.message}`)); // guardar não pode impedir a conferência
  await verifyInfinitePay(id, { transactionNsu, slug });
}

/**
 * InfinitePay: os identificadores chegam no webhook ou no retorno ao painel (não têm assinatura);
 * quem prova o pagamento é a consulta /payment_check com o handle do recebedor.
 */
export async function verifyInfinitePay(id, { transactionNsu, slug }) {
  const order = await orderById(id);
  if (!order || order.method !== "infinitepay" || order.status === "paid") return;
  const check = await createInfinitePay({ handle: order.ip_handle, apiKey: order.ip_key_enc ? decryptSecret(order.ip_key_enc) : null })
    .paymentCheck({ orderNsu: order.id, transactionNsu, slug });
  if (check.paid && check.amountCents === order.amount_cents) {
    await settle(order.id, { actor: { type: "system", id: null, name: "InfinitePay" }, from: AUTOMATIC, automatic: true });
  }
}

/** Pedido da própria conta (ou cobrança do Pix da plataforma). */
export async function getCharge(partnerId, id) {
  const order = await orderById(id);
  if (!order) {
    const charge = pix.chargeView(await pix.getChargeFor({ partnerId, id }));
    return { ...charge, method: "platform", kind: charge.purpose === "panel" ? "monthly" : charge.purpose === "extra" ? "panel_extra" : "credits", credits: charge.quantity };
  }
  if (order.partner_id !== partnerId) throw notFound("Pedido");
  const current = await refreshOrder(order);
  return view(current, payee(await rowOf(receiverOfOrder(current)), current));
}

export async function recentOrders(partnerId) {
  const rows = await select(`SELECT * FROM revenda_pro_orders WHERE partner_id=:partner AND status<>'paid'
    AND created_at > now() - interval '7 days' ORDER BY created_at DESC LIMIT 5`, { partner: partnerId });
  return rows.filter((o) => ["rejected", "waiting"].includes(o.status) || (OPEN.includes(o.status) && (!o.expires_at || new Date(o.expires_at) > new Date()))).map((o) => view(o));
}

/** Pix na chave: quem pagou avisa e o pedido sobe para o recebedor conferir. */
export async function claimOrder(partnerId, id) {
  const order = await orderById(id);
  if (!order || order.partner_id !== partnerId || order.method !== "pix_key") throw notFound("Pedido");
  await execute(`UPDATE revenda_pro_orders SET status='claimed' WHERE id=:id AND status='pending'`, { id });
  if (order.status === "pending" && order.seller_partner_id) {
    const buyer = await Partner.findByPk(partnerId, { attributes: ["name"] });
    alertLater(order.seller_partner_id, { kind: "payment", severity: "important", link: "#/recebimentos", key: `order-claim:${id}`,
      title: "Pix informado: confira e confirme",
      message: `${buyer?.name || "Uma revenda"} avisou que pagou ${money(order.amount_cents)} (${orderWhat(order)}) na sua chave Pix. Confira no seu banco e confirme em Recebimentos.` });
  }
  return getCharge(partnerId, id);
}

/* ---------- Lado de quem recebe: `by` = { networkId } (admin/DeltaTV) ou { sellerId } (Master) ---------- */

const receivedBy = (by) => (by.sellerId
  ? { where: "o.seller_partner_id=:sellerId", replacements: { sellerId: by.sellerId } }
  : { where: "o.seller_partner_id IS NULL AND o.network_id=:networkId", replacements: { networkId: by.networkId } });

export async function listOrders(by, { page, pageSize }) {
  const scope = receivedBy(by);
  const where = `FROM revenda_pro_orders o JOIN partners p ON p.id=o.partner_id WHERE ${scope.where}`;
  const pending = await select(`SELECT o.* ${where} AND o.status='waiting' ORDER BY o.created_at LIMIT 20`, scope.replacements);
  for (const order of pending) await release(order); // o vendedor pode ter comprado créditos
  const [rows, [{ total }], [{ waiting }]] = await Promise.all([
    select(`SELECT o.*, p.name AS partner_name, p.contact_email AS partner_email ${where}
      ORDER BY (o.status IN ('claimed','waiting')) DESC, o.created_at DESC LIMIT :limit OFFSET :offset`,
    { ...scope.replacements, limit: pageSize, offset: (page - 1) * pageSize }),
    select(`SELECT count(*)::int AS total ${where}`, scope.replacements),
    select(`SELECT count(*)::int AS waiting ${where} AND o.status IN ('claimed','waiting')`, scope.replacements),
  ]);
  const result = paged(rows.map((o) => view(o, { partnerName: o.partner_name, partnerEmail: o.partner_email, qrCode: null, qrCodeBase64: null, payUrl: null })), total, { page, pageSize });
  return { ...result, meta: { ...result.meta, waiting } };
}

async function ownOrder(by, id) {
  const order = await orderById(id);
  const mine = order && (by.sellerId ? order.seller_partner_id === by.sellerId : !order.seller_partner_id && order.network_id === by.networkId);
  if (!mine) throw notFound("Pedido");
  return order;
}
export async function confirmOrder(by, id, actor) {
  const order = await ownOrder(by, id);
  if (order.method === "mercadopago" && order.status !== "waiting") throw new AppError(409, "AUTOMATIC_ORDER", "Pedidos do Mercado Pago são confirmados sozinhos.");
  return view(await settle(id, { actor, decidedBy: actor?.id ?? null, from: ["pending", "claimed", "rejected", "waiting"] }));
}
export async function rejectOrder(by, id, reason, actor) {
  await ownOrder(by, id);
  const [changed] = await select(`UPDATE revenda_pro_orders SET status='rejected', note=:reason, decided_by=:by
    WHERE id=:id AND status IN ('pending','claimed') RETURNING *`, { id, reason, by: actor?.id ?? null });
  const row = Array.isArray(changed) ? changed[0] : changed;
  if (!row) throw new AppError(409, "INVALID_STATE", "Este pedido não está aguardando pagamento.");
  await audit({ actor, action: "revenda.order.reject", entityType: "revenda_order", entityId: id, metadata: { reason } });
  alertLater(row.partner_id, { kind: "payment", severity: "warning", link: row.kind === "panel_extra" ? "#/paineis" : "#/creditos", key: `order-reject:${id}`,
    title: "Pagamento não confirmado",
    message: `O pedido de ${money(row.amount_cents)} (${orderWhat(row)}) foi recusado${reason ? `: ${reason}` : "."} Se você já pagou, fale com ${row.kind === "panel_extra" ? "o suporte da sua rede" : "quem está acima de você"}.` });
  return view(row);
}
