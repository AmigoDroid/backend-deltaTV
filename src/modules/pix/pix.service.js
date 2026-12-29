import { Op } from "sequelize";
import { sequelize, Partner, Invoice, PixCharge, Device, Activation, License, Customer, Renewal, PixRefundCase } from "../../db/models/index.js";
import { alertLater, credits as nCredits, day, money, months as nMonths } from "../notifications/alerts.service.js";
import { env } from "../../config/env.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { pageOf, paged } from "../../shared/pagination.js";
import { getProvider, pixEnabled, runtimePixConfig, webhookUrlFor } from "./providers/index.js";
import { applyNotification as applyAdminPayment } from "../admin-payments/admin-payments.service.js";
import { confirmPaymentTx, refundPaymentTx } from "../billing/billing.service.js";
import { STOCK_KINDS, move } from "../stock/stock-ledger.js";
import { ensurePlan } from "../licenses/plan.service.js";
import { clearMirrorAuth } from "../mirror/mirror.cache.js";
import { priceOf, pricesFor } from "./pix.pricing.js";
import { normalizeMac } from "../../shared/mac.js";
import { generateCode, hashCode } from "../../shared/crypto.js";
import { addLicenseMonthsUTC } from "../../shared/dates.js";
import { activateLicenseById } from "../activations/activation.service.js";
import { isLiveLicense } from "../stock/stock-license.js";
import { creditMove } from "../credits/credit-ledger.js";
import { getPanelSettings } from "../revenda-pro/settings.service.js";
import { unitPriceOf, feeFor, isTopAccount, renewalEnd } from "../revenda-pro/panel.policy.js";
import { creditTable } from "../revenda-pro/credit-price.service.js";
import { applyExtra } from "../revenda-pro/extra-panel.service.js";
import { applyEmergency, lockTree, tellEmergency } from "../revenda-pro/emergency.service.js";
import { appRenewAddon } from "../whatsapp/app-renew.service.js";
import { rateFor, MAX_CREDIT_RECHARGE } from "../credits/credit.service.js";

/**
 * Cobranças Pix.
 *
 * Regra de ouro: o QUE foi comprado e QUANTO custa é decidido aqui, no servidor (fatura do banco / tabela de preços).
 * O front só escolhe "qual fatura" ou "quantas licenças de quantos meses". E quem confirma o pagamento é sempre o
 * provedor: a notificação (webhook) só diz "olhe o pagamento N"; o servidor consulta o pagamento direto na API do
 * provedor e confere (a) que a referência externa é desta cobrança e (b) que o valor pago é exatamente o cobrado.
 *
 * Entrega (fulfil) é atômica e idempotente: cobrança travada FOR UPDATE; a fatura é quitada (ou as licenças entram no
 * estoque) e a cobrança vira "paid" na MESMA transação. Reentrega de webhook, polling do front e conciliação do job
 * podem chegar juntos: só um entrega.
 *
 * Se o dinheiro chegou mas a entrega não é possível (valor diferente, fatura já quitada/cancelada à mão, cadastro
 * bloqueado) a cobrança vai para "review" com o motivo e aparece no painel admin — nada é entregue "no escuro".
 */
const SYSTEM = { type: "system", id: null, name: "Pix" };
const REUSE_MIN_REMAINING_MS = 3 * 60_000; // só reaproveita um QR pendente que ainda valha mais que isto
const CHECK_INTERVAL_MS = 4_000; // no máximo uma consulta ao provedor a cada 4 s por cobrança (polling do front)
const MAX_PENDING_PER_PARTNER = 10;
export const MAX_STOCK_QUANTITY = 1000;
const MAX_CHARGE_CENTS = 10_000_000; // R$ 100.000,00 por Pix
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export { pixEnabled, MAX_CREDIT_RECHARGE };
const MIN_CREDIT_CHARGE_CENTS = 100; // R$ 1,00

/* ---------- Apresentação ---------- */

const withRefs = [
  { model: Invoice, attributes: ["id", "competence"], required: false },
];

export function chargeView(c, { admin = false } = {}) {
  const pending = c.status === "pending";
  const j = {
    id: c.id, purpose: c.purpose, status: c.status, amountCents: c.amountCents,
    months: c.months, quantity: c.quantity, unitPriceCents: c.unitPriceCents, mac: c.mac ?? null,
    invoice: c.Invoice ? { id: c.Invoice.id, competence: c.Invoice.competence } : null,
    // O QR só é útil enquanto aguarda pagamento.
    qrCode: pending ? c.qrCode : null, qrCodeBase64: pending ? c.qrCodeBase64 : null,
    expiresAt: c.expiresAt, paidAt: c.paidAt, createdAt: c.createdAt,
  };
  if (!admin) return j;
  return {
    ...j, partner: c.Partner ? { id: c.Partner.id, name: c.Partner.name } : null, provider: c.provider, providerRef: c.providerRef,
    paidAmountCents: c.paidAmountCents, fulfilledAt: c.fulfilledAt, error: c.error,
  };
}

/* ---------- Criação ---------- */

function assertCanPay(partner) {
  if (["cancelled", "blocked"].includes(partner.status)) {
    throw new AppError(409, "INVALID_STATE", "Este cadastro não pode fazer pagamentos. Fale com a plataforma.");
  }
}

export const webhookUrl = async () => ((await runtimePixConfig()).provider === "mercadopago" ? webhookUrlFor("mercadopago") : undefined);

async function openCharge({ provider, partner, user, actor, fields, reuseWhere, description }) {
  const now = new Date();
  const reusable = await PixCharge.findOne({
    where: {
      partnerId: partner.id, status: "pending", provider: provider.name, providerRef: { [Op.ne]: null },
      expiresAt: { [Op.gt]: new Date(now.getTime() + REUSE_MIN_REMAINING_MS) }, amountCents: fields.amountCents, ...reuseWhere,
    },
    include: withRefs, order: [["createdAt", "DESC"]],
  });
  if (reusable) return reusable; // duplo clique / reabrir a tela: mesmo QR, sem cobrança duplicada

  const pending = await PixCharge.count({ where: { partnerId: partner.id, status: "pending", expiresAt: { [Op.gt]: now } } });
  if (pending >= MAX_PENDING_PER_PARTNER) {
    throw new AppError(429, "TOO_MANY_PENDING", "Você já tem vários Pix aguardando pagamento. Pague ou espere expirarem antes de gerar outro.");
  }
  const email = user?.email || partner.contactEmail;
  if (!email) throw new AppError(422, "PAYER_EMAIL_REQUIRED", "O cadastro não tem e-mail. Informe um e-mail de contato à plataforma.");

  const expiresAt = new Date(now.getTime() + env.pixExpirationMinutes * 60_000);
  const charge = await PixCharge.create({
    partnerId: partner.id, provider: provider.name, status: "pending", expiresAt, createdBy: user?.id ?? null, ...fields,
  });
  try {
    const r = await provider.createCharge({
      id: charge.id, amountCents: fields.amountCents, description, expiresAt,
      payer: { email, name: user?.name ?? partner.name }, notificationUrl: webhookUrlFor(provider.name),
    });
    await charge.update({ providerRef: r.providerRef, qrCode: r.qrCode, qrCodeBase64: r.qrCodeBase64, ticketUrl: r.ticketUrl, expiresAt: r.expiresAt ?? expiresAt });
  } catch (e) {
    await charge.update({ status: "failed", error: String(e.message).slice(0, 500) }).catch(() => {});
    throw e;
  }
  await audit({
    actor, action: "pix.create", entityType: "pix_charge", entityId: charge.id,
    metadata: { purpose: fields.purpose, amountCents: fields.amountCents, invoiceId: fields.invoiceId, months: fields.months, quantity: fields.quantity },
  });
  return reload(charge.id);
}

/** Mensalidade (parceiro de conteúdo ou qualquer parceiro com fatura): cobra o SALDO da fatura. */
export async function createInvoiceCharge({ partner, user, actor, invoiceId }) {
  const provider = await getProvider();
  assertCanPay(partner);
  const invoice = await Invoice.findOne({ where: { id: invoiceId, partnerId: partner.id } }); // outro parceiro => 404
  if (!invoice) throw notFound("Fatura");
  const remaining = invoice.amountCents - invoice.paidCents;
  if (["paid", "cancelled"].includes(invoice.status) || remaining <= 0) throw new AppError(409, "INVOICE_CLOSED", "Esta fatura não está em aberto.");
  return openCharge({
    provider, partner, user, actor, description: `Mensalidade ${invoice.competence} - ${partner.name}`,
    fields: { purpose: "invoice", invoiceId: invoice.id, amountCents: remaining },
    reuseWhere: { purpose: "invoice", invoiceId: invoice.id },
  });
}

/** Compra de licenças para o estoque do revendedor. O preço vem da tabela de preços, nunca do cliente. */
export async function createStockCharge({ partner, user, actor, months, quantity }) {
  const provider = await getProvider();
  assertCanPay(partner);
  if (!STOCK_KINDS.includes(partner.kind)) throw new AppError(422, "NOT_A_RESELLER", "Só revendedores compram licenças para estoque.");
  if (partner.parentPartnerId) throw new AppError(409, "MASTER_PURCHASE_REQUIRED", "Licenças desta revenda devem ser compradas do Master.");
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_STOCK_QUANTITY) {
    throw new AppError(422, "INVALID_QUANTITY", `Informe de 1 a ${MAX_STOCK_QUANTITY} licenças.`);
  }
  const unitPriceCents = await priceOf(partner.id, months);
  const amountCents = unitPriceCents * quantity;
  if (amountCents > MAX_CHARGE_CENTS) throw new AppError(422, "AMOUNT_TOO_HIGH", "Valor acima do limite por Pix. Faça em mais de uma compra.");
  const label = `${quantity} licença(s) de ${months} ${months === 1 ? "mês" : "meses"}`;
  return openCharge({
    provider, partner, user, actor, description: `${label} - ${partner.name}`,
    fields: { purpose: "stock", months, quantity, unitPriceCents, amountCents },
    reuseWhere: { purpose: "stock", months, quantity, unitPriceCents },
  });
}

/**
 * Recarga de créditos (saldo pré-pago para comprar licenças). O câmbio vem da tabela do admin, nunca do cliente:
 * o front só diz QUANTOS créditos quer; o valor em R$ é créditos × câmbio, calculado aqui.
 */
export async function createCreditCharge({ partner, user, actor, credits }) {
  const provider = await getProvider();
  assertCanPay(partner);
  if (!STOCK_KINDS.includes(partner.kind)) throw new AppError(422, "NOT_A_RESELLER", "Só revendedores têm carteira de créditos.");
  if (!Number.isInteger(credits) || credits < 1 || credits > MAX_CREDIT_RECHARGE) {
    throw new AppError(422, "INVALID_QUANTITY", `Informe de 1 a ${MAX_CREDIT_RECHARGE} créditos.`);
  }
  // Painel de Revenda: só Master compra, e sempre pelo valor do crédito da conta (combinado ou padrão).
  if (partner.panelPlan && partner.distributionRole !== "master") throw new AppError(403, "MASTER_REQUIRED", "Somente Revenda Master compra créditos.");
  const panel = partner.panelPlan ? await getPanelSettings(partner.ownerAdminId) : null;
  if (panel && credits < panel.minCredits) throw new AppError(422, "MIN_CREDITS", `A compra mínima é de ${panel.minCredits} créditos.`);
  const rateCents = panel ? unitPriceOf(await creditTable(partner, panel), credits) : await rateFor(partner.id);
  if (!rateCents) throw new AppError(422, "CREDIT_NOT_AVAILABLE", "A recarga de créditos não está disponível no momento. Fale com a plataforma.");
  const amountCents = rateCents * credits;
  if (amountCents < MIN_CREDIT_CHARGE_CENTS) throw new AppError(422, "AMOUNT_TOO_LOW", "Valor abaixo do mínimo de R$ 1,00 por Pix. Recarregue mais créditos.");
  if (amountCents > MAX_CHARGE_CENTS) throw new AppError(422, "AMOUNT_TOO_HIGH", "Valor acima do limite por Pix. Faça em mais de uma recarga.");
  return openCharge({
    provider, partner, user, actor, description: `${credits} crédito(s) - ${partner.name}`,
    fields: { purpose: "credit", quantity: credits, unitPriceCents: rateCents, amountCents },
    reuseWhere: { purpose: "credit", quantity: credits, unitPriceCents: rateCents },
  });
}

/** Mensalidade do painel Revenda Pro do Master principal, paga no Pix da plataforma. `quantity` = meses. */
export async function createPanelCharge({ partner, user, actor, months, emergency = null }) {
  const provider = await getProvider();
  assertCanPay(partner);
  // Mensalidade: o Master principal paga à DeltaTV; quem está abaixo de uma conta própria também (a conta própria não recebe).
  const parent = partner.parentPartnerId ? await Partner.findByPk(partner.parentPartnerId, { attributes: ["id", "revendaHouse"] }) : null;
  if (!partner.panelPlan || !(isTopAccount(partner) || parent?.revendaHouse || emergency)) throw new AppError(422, "MONTHLY_NOT_AVAILABLE", "A mensalidade é cobrada só do Master principal.");
  if (!Number.isInteger(months) || months < 1 || months > 36) throw new AppError(422, "INVALID_QUANTITY", "Informe de 1 a 36 meses.");
  // Renovação pelo app ligada na rede: soma o valor por conta da árvore na mensalidade do Master principal.
  const rateCents = feeFor(partner, await getPanelSettings(partner.ownerAdminId)) + (await appRenewAddon(partner)).addonCents;
  const amountCents = rateCents * months;
  if (amountCents > MAX_CHARGE_CENTS) throw new AppError(422, "AMOUNT_TOO_HIGH", "Valor acima do limite por Pix. Pague menos meses por vez.");
  const fields = { purpose: "panel", quantity: months, unitPriceCents: rateCents, emergency };
  return openCharge({
    provider, partner, user, actor, description: `Mensalidade Revenda Pro (${months} mês(es)) - ${partner.name}`,
    fields: { ...fields, amountCents }, reuseWhere: { ...fields, emergency: emergency ? { [Op.contains]: { from: emergency.from } } : null },
  });
}

/** Painel IPTV extra pago à DeltaTV. Quem calcula o valor e a data é extra-panel.service.js. `quantity` = meses. */
export async function createExtraPanelCharge({ partner, user, actor, months, amountCents, unitCents, name, panelId, panelUntil }) {
  const provider = await getProvider();
  assertCanPay(partner);
  const fields = { purpose: "extra", quantity: months, unitPriceCents: unitCents, panelId, panelUntil };
  return openCharge({ provider, partner, user, actor, description: `Painel IPTV extra ${name} (${months} mês(es)) - ${partner.name}`.slice(0, 200), fields: { ...fields, amountCents }, reuseWhere: fields });
}

/* ---------- Estado e entrega ---------- */

// O provedor da cobrança precisa ser o que está configurado agora (trocar PIX_PROVIDER não pode confundir cobranças antigas).
const providerFor = async (name) => {
  if (!await pixEnabled()) return null;
  const p = await getProvider();
  return p.name === name ? p : null;
};

function reload(id) {
  return PixCharge.findByPk(id, { include: [...withRefs, { model: Partner, attributes: ["id", "name"] }] });
}

async function expireIfDue(charge) {
  // Vencimento do QR não é prova de não pagamento. Só o provedor pode confirmar
  // cancelamento/expiração; preservar pendência para a conciliação recuperar webhooks perdidos.
  return charge;
}

/** Entrega o que foi comprado, de forma atômica e idempotente. `info` = pagamento já consultado no provedor. */
async function fulfil(chargeId, info, actor) {
  let outcome;
  const emergency = Boolean((await PixCharge.findByPk(chargeId, { attributes: ["emergency"] }))?.emergency);
  try {
    outcome = await sequelize.transaction(async (t) => {
      if (emergency) await lockTree(t);
      const c = await PixCharge.findByPk(chargeId, { transaction: t, lock: t.LOCK.UPDATE });
      if (!c) throw notFound("Cobrança");
      if (c.status === "paid" || c.status === "refunded") return { already: true, reactivated: false };
      if (info.amountCents !== c.amountCents) {
        throw new AppError(422, "AMOUNT_MISMATCH", `Valor pago (${(info.amountCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}) diferente do cobrado (${(c.amountCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}).`);
      }
      const now = new Date();
      let paymentId = null;
      let reactivated = false;
      let done = null; // renovação emergencial do Revenda Pro

      if (c.purpose === "invoice") {
        const r = await confirmPaymentTx(t, c.invoiceId, {
          amountCents: info.amountCents, method: "pix", provider: c.provider, providerRef: info.providerRef, origin: "webhook",
          note: `Pix ${c.id.slice(0, 8)}`,
        }, { ...actor, type: actor.type ?? "system" });
        paymentId = r.payment.id;
        reactivated = r.reactivated;
      } else if (c.purpose === "license") {
        const sold = await fulfilLicenseSale(t, c);
        await c.update({ licenseId: sold.licenseId }, { transaction: t });
      } else if (c.purpose === "credit") {
        const partner = await Partner.findByPk(c.partnerId, { transaction: t });
        if (!partner || !STOCK_KINDS.includes(partner.kind) || ["cancelled", "blocked"].includes(partner.status)) {
          throw new AppError(409, "INVALID_STATE", "O cadastro não pode receber créditos no estado atual.");
        }
        // credit_ledger tem índice único por cobrança: um mesmo Pix nunca credita duas vezes.
        const balance = await creditMove(t, {
          partnerId: c.partnerId, delta: c.quantity, kind: "topup", rateCents: c.unitPriceCents, chargeId: c.id,
          note: `Recarga via Pix (${c.id.slice(0, 8)})`, actor: { id: null, name: "Pix" },
        });
        await audit({
          actor, action: "credit.topup", entityType: "partner", entityId: c.partnerId,
          metadata: { source: "pix", chargeId: c.id, credits: c.quantity, rateCents: c.unitPriceCents, balance }, transaction: t,
        });
      } else if (c.purpose === "panel") {
        const partner = await Partner.findByPk(c.partnerId, { transaction: t, lock: t.LOCK.UPDATE });
        if (!partner?.panelPlan || ["cancelled", "blocked", "deleted"].includes(partner.status)) {
          throw new AppError(409, "INVALID_STATE", "O cadastro não pode renovar o painel no estado atual.");
        }
        const settings = await getPanelSettings(partner.ownerAdminId, t);
        done = await applyEmergency(t, partner, c.emergency, actor);
        await partner.update({ endsAt: renewalEnd(partner, c.quantity), panelPlan: "paid", panelGraceDays: settings.graceDays, deviceLimit: null }, { transaction: t });
        reactivated = true; // os clientes voltam na hora
      } else if (c.purpose === "extra") {
        const done = await applyExtra(t, { partnerId: c.partnerId, panelId: c.panelId, months: c.quantity, until: c.panelUntil });
        if (!done) throw new AppError(409, "PANEL_REMOVED", "O painel extra foi removido antes de o pagamento cair. Combine com a revenda ou devolva.");
      } else {
        const partner = await Partner.findByPk(c.partnerId, { transaction: t, lock: t.LOCK.UPDATE });
        // A provider may confirm a formerly expired/cancelled Pix after this account joined a Master.
        // The existing outer catch marks it for reconciliation, WITHOUT granting stock or losing payment.
        if (c.purpose === "stock" && partner?.parentPartnerId) {
          throw new AppError(409, "LEGACY_STOCK_PIX_REVIEW", "Pix recebido após vínculo ao Master: concilie ou reembolse; não entregue estoque diretamente.");
        }
        if (!partner || !STOCK_KINDS.includes(partner.kind) || ["cancelled", "blocked"].includes(partner.status)) {
          throw new AppError(409, "INVALID_STATE", "O cadastro não pode receber licenças no estado atual.");
        }
        await ensurePlan(c.months, { transaction: t });
        const balance = await move(t, {
          partnerId: c.partnerId, months: c.months, delta: c.quantity, kind: "grant", actor: { id: null, name: "Pix" },
          unitPriceCents: c.unitPriceCents, note: `Compra via Pix (${c.id.slice(0, 8)})`,
        });
        await audit({
          actor, action: "stock.grant", entityType: "partner", entityId: c.partnerId,
          metadata: { source: "pix", chargeId: c.id, months: c.months, quantity: c.quantity, unitPriceCents: c.unitPriceCents, balance }, transaction: t,
        });
      }
      await c.update({
        status: "paid", paidAt: info.paidAt ?? now, paidAmountCents: info.amountCents, fulfilledAt: now, paymentId, error: null,
      }, { transaction: t });
      await audit({
        actor, action: "pix.paid", entityType: "pix_charge", entityId: c.id,
        metadata: { purpose: c.purpose, partnerId: c.partnerId, amountCents: c.amountCents, invoiceId: c.invoiceId, months: c.months, quantity: c.quantity }, transaction: t,
      });
      return { already: false, reactivated, emergency: done };
    });
  } catch (e) {
    if (e instanceof AppError && e.status < 500) {
      // Dinheiro recebido, entrega impossível: fica para revisão do admin (nunca se perde, nunca entrega errado).
      await PixCharge.update(
        { status: "review", paidAt: info.paidAt ?? new Date(), paidAmountCents: info.amountCents, error: `${e.code}: ${e.message}`.slice(0, 500) },
        { where: { id: chargeId, status: { [Op.in]: ["pending", "expired", "cancelled", "failed", "review"] } } },
      );
      await audit({ actor, action: "pix.review", entityType: "pix_charge", entityId: chargeId, result: "failure", metadata: { code: e.code, amountCents: info.amountCents } });
      return reload(chargeId);
    }
    throw e;
  }
  if (outcome.reactivated) clearMirrorAuth(); // parceria reativada pelo pagamento: o espelho não pode seguir negando pelo cache
  const charge = await reload(chargeId);
  if (outcome.emergency) tellEmergency(charge.partnerId, outcome.emergency, { ref: charge.id, months: charge.quantity }).catch(() => {});
  else if (!outcome.already) pixAlert(charge).catch(() => {});
  return charge;
}

/** Sino: Pix da plataforma confirmado (créditos ou painel). Uma vez por cobrança. */
async function pixAlert(c) {
  if (!c || c.status !== "paid" || !["credit", "panel", "extra"].includes(c.purpose)) return;
  if (c.purpose === "extra") {
    alertLater(c.partnerId, { kind: "payment", severity: "success", link: "#/paineis", key: `pix-paid:${c.id}`, title: "Pagamento confirmado: painel extra", message: `Recebemos o seu Pix de ${money(c.amountCents)}. O painel extra está liberado${c.panelUntil ? ` até ${day(c.panelUntil)}` : ""}.` });
    return;
  }
  if (c.purpose === "credit") {
    alertLater(c.partnerId, { kind: "payment", severity: "success", link: "#/creditos", key: `pix-paid:${c.id}`,
      title: `Pagamento confirmado: ${nCredits(c.quantity)}`, message: `Recebemos o seu Pix de ${money(c.amountCents)}. ${nCredits(c.quantity)} já ${Number(c.quantity) === 1 ? "está" : "estão"} na sua conta.` });
  } else {
    const p = await Partner.findByPk(c.partnerId, { attributes: ["endsAt"] });
    alertLater(c.partnerId, { kind: "payment", severity: "success", link: "#/painel", key: `pix-paid:${c.id}`,
      title: "Pagamento confirmado: painel renovado", message: `Recebemos o seu Pix de ${money(c.amountCents)}. O seu painel foi renovado por ${nMonths(c.quantity)}${p?.endsAt ? `, até ${day(p.endsAt)}` : ""}.` });
  }
}

/**
 * Compensação de devolução CONFIRMADA no provedor. Nunca cria saldo negativo,
 * nunca revoga automaticamente uma licença já entregue. Se o estoque/crédito foi
 * consumido, registra uma pendência de cobrança no próprio Pix, auditada.
 */
async function applyRefund(chargeId, actor) {
  let unresolved = null;
  const outcome = await sequelize.transaction(async (t) => {
    const c = await PixCharge.findByPk(chargeId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!c || (c.status === "refunded" && c.error === "Devolução conciliada e compensada.")) return { already: true };
    if (!["paid", "review", "refunded"].includes(c.status)) return { ignored: true };
    // Nunca reabrir decisão administrativa finalizada nem estornar o benefício duas vezes.
    const priorCase = await PixRefundCase.findOne({ where: { chargeId: c.id }, transaction: t, lock: t.LOCK.UPDATE });
    if (priorCase && priorCase.status !== "pending") return { already: true, decision: priorCase.status };
    let compensated = false;
    if (c.status === "review" && !c.fulfilledAt) {
      compensated = true; // nenhuma entrega ocorreu
    } else if (c.purpose === "invoice" && c.paymentId) {
      await refundPaymentTx(t, c.paymentId, { reason: `Devolução Pix ${c.id}`, providerConfirmed: true }, actor);
      compensated = true;
    } else if (c.purpose === "credit") {
      // Verificar antes de debitar: o saldo pode já ter sido usado para compras.
      const [rows] = await sequelize.query("SELECT balance FROM credit_wallets WHERE partner_id = :id FOR UPDATE", { replacements: { id: c.partnerId }, transaction: t });
      if (Number(rows[0]?.balance ?? 0) >= c.quantity) {
        await creditMove(t, { partnerId: c.partnerId, delta: -c.quantity, kind: "adjust", note: `Estorno Pix ${c.id}`, actor });
        compensated = true;
      } else unresolved = "Créditos já consumidos: cobrança devolvida; ajuste financeiro/recuperação de dívida obrigatório.";
    } else if (c.purpose === "stock") {
      const [rows] = await sequelize.query("SELECT quantity FROM license_stock WHERE partner_id = :id AND months = :months FOR UPDATE", { replacements: { id: c.partnerId, months: c.months }, transaction: t });
      if (Number(rows[0]?.quantity ?? 0) >= c.quantity) {
        await move(t, { partnerId: c.partnerId, months: c.months, delta: -c.quantity, kind: "adjust", actor, note: `Estorno Pix ${c.id}` });
        compensated = true;
      } else unresolved = "Estoque já utilizado: cobrança devolvida; ajuste financeiro/recuperação de dívida obrigatório.";
    } else if (c.purpose === "panel") {
      unresolved = "Mensalidade já aplicada ao painel: ajuste o vencimento da conta manualmente.";
    } else if (c.purpose === "extra") {
      unresolved = "Painel extra já liberado: combine a devolução com a revenda.";
    } else if (c.purpose === "license") {
      unresolved = "Licença já entregue: decisão administrativa necessária sobre manutenção, bloqueio ou cobrança do benefício.";
    } else {
      unresolved = "Entrega sem referência para compensação automática: revisar manualmente.";
    }
    // Persistir uma pendência própria: não confundir cobrança do provedor com dívida recebida.
    const [refundCase] = await PixRefundCase.findOrCreate({
      where: { chargeId: c.id },
      defaults: { chargeId: c.id, amountCents: c.amountCents, status: compensated ? "compensated" : "pending" },
      transaction: t,
    });
    if (compensated && ["pending", "receivable"].includes(refundCase.status)) {
      await refundCase.update({ status: "compensated", decision: "automatic", resolvedAt: new Date() }, { transaction: t });
    }
    await c.update({ status: "refunded", error: compensated ? "Devolução conciliada e compensada." : unresolved }, { transaction: t });
    await audit({ actor, action: compensated ? "pix.refund.compensated" : "pix.refund.needs_review", entityType: "pix_charge", entityId: c.id,
      result: compensated ? "success" : "failure", metadata: { purpose: c.purpose, amountCents: c.amountCents, compensated, unresolved }, transaction: t });
    return { compensated, unresolved };
  });
  return outcome;
}

/** Casos abertos: dinheiro já foi devolvido, mas o benefício não pôde ser debitado. */
export async function listRefundCases({ status, page, pageSize }) {
  const where = status ? { status } : {};
  const { rows, count } = await PixRefundCase.findAndCountAll({ where,
    order: [["createdAt", "DESC"]], ...pageOf({ page, pageSize }),
  });
  return paged(await Promise.all(rows.map(async c => ({
    ...c.toJSON(), charge: await PixCharge.findByPk(c.chargeId, {
      attributes: ["id", "purpose", "partnerId", "licenseId", "mac", "status", "amountCents", "error"],
    }),
  }))), count, { page, pageSize });
}

/** Decisão comercial de uma devolução: nenhum dos estados faz transferência financeira. */
export async function decideRefundCase(id, { action, reason }, actor) {
  const initial = await PixRefundCase.findByPk(id);
  if (!initial) throw notFound("Pendência de estorno");
  return sequelize.transaction(async t => {
    // Ordem global de travas: cobrança -> caso. Evita deadlock com applyRefund().
    const charge = await PixCharge.findByPk(initial.chargeId, { transaction: t, lock: t.LOCK.UPDATE });
    const c = await PixRefundCase.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!c || c.chargeId !== initial.chargeId) throw notFound("Pendência de estorno");
    if (!charge || charge.status !== "refunded") throw new AppError(409, "REFUND_NOT_CONFIRMED", "O Pix ainda não foi confirmado como devolvido.");
    const pending = ["pending", "receivable"].includes(c.status);
    if (!pending) throw new AppError(409, "CASE_CLOSED", "Esta pendência já foi encerrada.");
    if (action === "record_receivable") {
      if (c.status === "receivable") throw new AppError(409, "ALREADY_RECEIVABLE", "A cobrança a recuperar já está registrada.");
      await c.update({ status: "receivable", decision: "record_receivable", notes: reason }, { transaction: t });
    } else if (action === "waive") {
      await c.update({ status: "waived", decision: "waive", notes: reason, resolvedAt: new Date(), resolvedBy: actor.id ?? null }, { transaction: t });
    } else if (action === "mark_recovered") {
      // Confirmação OPERACIONAL de cobrança externa já recebida; não gera pagamento nem debita saldo.
      if (c.status !== "receivable") throw new AppError(409, "RECEIVABLE_REQUIRED", "Registre primeiro o valor a recuperar.");
      await c.update({ status: "recovered", decision: "manual_external_receipt", notes: reason,
        resolvedAt: new Date(), resolvedBy: actor.id ?? null }, { transaction: t });
    } else throw new AppError(422, "INVALID_DECISION", "Decisão inválida.");
    await audit({ actor, action: `pix.refund.case.${action}`, entityType: "pix_refund_case", entityId: c.id,
      metadata: { chargeId: charge.id, amountCents: c.amountCents, purpose: charge.purpose, reason }, transaction: t });
    return c.toJSON();
  });
}

/** Cancelamento exclusivamente da licença criada por ESTE Pix. Nunca cancela renovação de outra compra. */
export async function revokeRefundedLicense(id, { reason }, actor) {
  const initial = await PixRefundCase.findByPk(id);
  if (!initial) throw notFound("Pendência de estorno");
  const result = await sequelize.transaction(async t => {
    // Mesma ordem de bloqueio usada na conciliação Pix.
    const charge = await PixCharge.findByPk(initial.chargeId, { transaction: t, lock: t.LOCK.UPDATE });
    const c = await PixRefundCase.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!c || c.chargeId !== initial.chargeId || c.status !== "pending") throw new AppError(409, "CASE_NOT_PENDING", "Pendência não está aberta para cancelamento de licença.");
    if (!charge || charge.status !== "refunded" || charge.purpose !== "license" || !charge.licenseId)
      throw new AppError(409, "INVALID_LICENSE_REFUND", "Não existe licença Pix devolvida associada a este caso.");
    const license = await License.findByPk(charge.licenseId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!license) throw notFound("Licença");
    // Evita destruir meses legitimamente pagos anteriormente ou depois deste Pix.
    const otherSales = await PixCharge.count({ where: { licenseId: license.id, id: { [Op.ne]: charge.id }, status: "paid" }, transaction: t });
    const renewals = await Renewal.count({ where: { licenseId: license.id }, transaction: t });
    if (otherSales || renewals || !String(license.notes ?? "").includes(`(${charge.id.slice(0, 8)})`))
      throw new AppError(409, "LICENSE_MIXED_PURCHASES", "Esta licença pode conter períodos de outras compras. Use o tratamento financeiro, sem cancelar o prazo inteiro.");
    await license.update({ status: "cancelled", statusReason: `Pix devolvido: ${reason}`.slice(0, 500) }, { transaction: t });
    await c.update({ status: "compensated", decision: "revoke_license", notes: reason,
      resolvedAt: new Date(), resolvedBy: actor.id ?? null }, { transaction: t });
    await charge.update({ error: "Devolução conciliada: licença exclusiva cancelada por decisão administrativa." }, { transaction: t });
    await audit({ actor, action: "pix.refund.license_revoke", entityType: "pix_refund_case", entityId: c.id,
      metadata: { chargeId: charge.id, licenseId: license.id, reason }, transaction: t });
    return c.toJSON();
  });
  clearMirrorAuth();
  return result;
}

/** Retenta somente a compensação de uma devolução já identificada no provedor. */
export async function retryRefundCompensation(id, actor) {
  const charge = await PixCharge.findByPk(id);
  if (!charge) throw notFound("Cobrança");
  if (charge.status !== "refunded") throw new AppError(409, "NOT_REFUNDED", "A cobrança ainda não está devolvida.");
  await applyRefund(id, actor);
  return reload(id);
}

/** Aplica ao banco o estado que o PROVEDOR informou sobre o pagamento. */
async function applyProviderState(chargeId, info, actor = SYSTEM) {
  const charge = await PixCharge.findByPk(chargeId);
  if (!charge) return null;
  // Segurança: o pagamento consultado precisa ser o desta cobrança (referência externa e id do provedor batem).
  if ((info.externalReference && info.externalReference !== charge.id) || !charge.providerRef || info.providerRef !== charge.providerRef) {
    console.error(`[pix] pagamento ${info.providerRef} não corresponde à cobrança ${charge.id}; ignorado`);
    return reload(chargeId);
  }
  if (info.status === "paid") return fulfil(chargeId, info, actor);
  if (info.status === "cancelled" && charge.status === "pending") {
    await PixCharge.update({ status: new Date(charge.expiresAt) <= new Date() ? "expired" : "cancelled" }, { where: { id: chargeId, status: "pending" } });
  } else if (info.status === "refunded" && ["paid", "review"].includes(charge.status)) {
    await applyRefund(chargeId, actor);
  }

  return expireIfDue(await reload(chargeId));
}

/** Consulta o provedor e atualiza uma cobrança pendente (confirmação mesmo sem webhook, ex.: ambiente local). */
async function refreshIfPending(charge, { force = false } = {}) {
  if (!["pending", "expired"].includes(charge.status)) return charge;
  const provider = await providerFor(charge.provider);
  const recent = charge.lastCheckedAt && Date.now() - new Date(charge.lastCheckedAt).getTime() < CHECK_INTERVAL_MS;
  if (!provider || !charge.providerRef || (recent && !force)) return expireIfDue(charge);
  try {
    await PixCharge.update({ lastCheckedAt: new Date() }, { where: { id: charge.id } });
    const info = await provider.getPayment(charge.providerRef);
    return (await applyProviderState(charge.id, info, SYSTEM)) ?? charge;
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    console.error(`[pix] consulta da cobrança ${charge.id} falhou: ${e.code}`); // provedor fora do ar: segue com o estado local
    return expireIfDue(charge);
  }
}

/* ---------- Consultas do parceiro ---------- */

export async function getChargeFor({ partnerId, id }) {
  const charge = await PixCharge.findOne({ where: { id, partnerId }, include: withRefs }); // de outro parceiro => 404
  if (!charge) throw notFound("Cobrança");
  return refreshIfPending(charge);
}

export async function listChargesFor({ partnerId, page, pageSize }) {
  const { rows, count } = await PixCharge.findAndCountAll({
    where: { partnerId, status: { [Op.ne]: "failed" } }, include: withRefs, order: [["createdAt", "DESC"]], ...pageOf({ page, pageSize }),
  });
  return paged(rows.map((c) => chargeView(c)), count, { page, pageSize });
}

/* ---------- Webhook ---------- */

/**
 * Notificação do provedor: só traz o id do pagamento. Consulta o pagamento na API do provedor (fonte da verdade) e aplica.
 * Pagamento que não é de uma cobrança nossa (outra integração na mesma conta) é ignorado com 200 para não gerar reentregas.
 */
export async function handleNotification(providerName, paymentId, actor) {
  const provider = await providerFor(providerName);
  if (!provider) throw new AppError(404, "NOT_FOUND", "Provedor desconhecido.");
  let info;
  try {
    info = await provider.getPayment(paymentId);
  } catch (e) {
    if (e instanceof AppError && e.code === "PIX_PAYMENT_NOT_FOUND") return { ignored: true };
    throw e; // indisponibilidade do provedor: erro 5xx => o provedor reenvia a notificação depois
  }
  if (!info.externalReference || !UUID.test(info.externalReference)) return { ignored: true };
  const charge = await PixCharge.findByPk(info.externalReference);
  if (!charge) { // não é de parceiro: pode ser o pagamento de um Admin à DeltaTV
    const paid = await applyAdminPayment(provider.name, info, actor);
    return paid ? { ignored: false, status: paid.status } : { ignored: true };
  }
  if (charge.provider !== provider.name) return { ignored: true };
  const after = await applyProviderState(charge.id, info, actor);
  return { ignored: false, status: after?.status };
}

/* ---------- Administração ---------- */

export async function listCharges({ status, partnerId, purpose, page, pageSize }) {
  const where = {};
  if (status) where.status = status;
  if (partnerId) where.partnerId = partnerId;
  if (purpose) where.purpose = purpose;
  const { rows, count } = await PixCharge.findAndCountAll({
    where, include: [...withRefs, { model: Partner, attributes: ["id", "name"] }], order: [["createdAt", "DESC"]], ...pageOf({ page, pageSize }),
  });
  return paged(rows.map((c) => chargeView(c, { admin: true })), count, { page, pageSize });
}

/** Reconsulta o provedor e reaplica (cobrança em revisão, webhook perdido...). Seguro repetir: a entrega é idempotente. */
export async function reprocessCharge(id, actor) {
  const charge = await PixCharge.findByPk(id);
  if (!charge) throw notFound("Cobrança");
  const provider = await providerFor(charge.provider);
  if (!provider) throw new AppError(409, "PIX_PROVIDER_MISMATCH", "O provedor configurado agora não é o desta cobrança.");
  if (!charge.providerRef) throw new AppError(409, "NO_PROVIDER_REF", "Cobrança sem pagamento no provedor.");
  const info = await provider.getPayment(charge.providerRef);
  await audit({ actor, action: "pix.reprocess", entityType: "pix_charge", entityId: id, metadata: { providerStatus: info.rawStatus } });
  return chargeView(await applyProviderState(id, info, actor), { admin: true });
}

/** Admin tratou à mão (lançou o estoque/pagamento e/ou devolveu o dinheiro): tira a cobrança da fila de revisão. */
export async function resolveCharge(id, { note }, actor) {
  const [n] = await PixCharge.update(
    { status: "paid", fulfilledAt: new Date(), error: `Resolvido manualmente por ${actor?.name ?? "administrador"}: ${note}`.slice(0, 500) },
    { where: { id, status: "review" } },
  );
  if (!n) throw new AppError(409, "NOT_IN_REVIEW", "Só cobranças em revisão podem ser resolvidas manualmente.");
  await audit({ actor, action: "pix.resolve", entityType: "pix_charge", entityId: id, metadata: { note } });
  return chargeView(await reload(id), { admin: true });
}

/** Somente com PIX_PROVIDER=mock (desenvolvimento): marca a cobrança como paga, como se o banco tivesse confirmado. */
export async function simulatePayment(id, actor) {
  const provider = await getProvider();
  if (provider.name !== "mock") throw new AppError(404, "NOT_FOUND", "Rota não encontrada.");
  const charge = await PixCharge.findByPk(id);
  if (!charge) throw notFound("Cobrança");
  provider.simulate(charge.providerRef, "paid");
  const info = await provider.getPayment(charge.providerRef);
  return chargeView(await applyProviderState(id, info, actor), { admin: true });
}

/**
 * Job periódico: (1) confere no provedor as cobranças pendentes (webhook pode ter se perdido) e (2) expira as vencidas.
 * Falha de uma cobrança não interrompe as demais.
 */
export async function reconcile({ limit = 100 } = {}) {
  if (!await pixEnabled()) return { checked: 0, paid: 0, expired: 0 };
  const provider = await getProvider();
  const rows = await PixCharge.findAll({
    where: { status: { [Op.in]: ["pending", "expired"] }, provider: provider.name,
      providerRef: { [Op.ne]: null }, createdAt: { [Op.lt]: new Date(Date.now() - 2 * 60_000) },
      // Não varrer indefinidamente o histórico, mas recuperar pagamentos após expiração do QR.
      [Op.or]: [{ status: "pending" }, { createdAt: { [Op.gte]: new Date(Date.now() - 30 * 86400000) } }] },
    order: [["lastCheckedAt", "ASC NULLS FIRST"], ["createdAt", "ASC"]], limit,
  });
  let checked = 0;
  let paid = 0;
  let expired = 0;
  for (const c of rows) {
    try {
      const info = await provider.getPayment(c.providerRef);
      await PixCharge.update({ lastCheckedAt: new Date() }, { where: { id: c.id } });
      const after = await applyProviderState(c.id, info, SYSTEM);
      checked++;
      if (after?.status === "paid") paid++;
      if (after?.status === "expired") expired++; // vencida e sem pagamento no provedor
    } catch (e) {
      console.error(`[pix] conciliação da cobrança ${c.id}: ${e.code ?? e.message}`);
    }
  }
  // Também confere devoluções de Pix pagos recentes; o webhook de estorno pode se perder.
  // Lote separado impede que uma fila de pendentes impeça a conciliação dos estornos.
  const refundCandidates = await PixCharge.findAll({
    where: { status: "paid", provider: provider.name, providerRef: { [Op.ne]: null },
      paidAt: { [Op.gte]: new Date(Date.now() - 30 * 86400000) },
      [Op.or]: [{ lastCheckedAt: null }, { lastCheckedAt: { [Op.lt]: new Date(Date.now() - 12 * 3600000) } }] },
    order: [["lastCheckedAt", "ASC NULLS FIRST"], ["paidAt", "DESC"]], limit: Math.min(limit, 20),
  });
  for (const c of refundCandidates) {
    try {
      const info = await provider.getPayment(c.providerRef);
      await PixCharge.update({ lastCheckedAt: new Date() }, { where: { id: c.id } });
      if (info.status === "refunded") await applyProviderState(c.id, info, SYSTEM);
      checked++;
    } catch (e) {
      console.error(`[pix] conferência de devolução ${c.id}: ${e.code ?? e.message}`);
    }
  }
  // Não expirar cobranças não consultadas: podem estar pagas no provedor.
  return { checked, paid, expired };
}


/* ================= Licença individual comprada pelo SITE (cliente final, sem login) ================= */

export const LICENSE_SALE_MONTHS = 12; // licença anual
const MAX_PENDING_PER_MAC = 3;
const fmtDate = (d) => new Date(d).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });

/** O que está à venda no site e por quanto. O preço vem da tabela geral (license_prices, partner_id NULL) — nunca do cliente. */
export async function licenseOffer() {
  const months = LICENSE_SALE_MONTHS;
  if (!await pixEnabled()) return { enabled: false, months, priceCents: null };
  const found = (await pricesFor(null)).find((p) => p.months === months);
  return { enabled: !!found, months, priceCents: found?.priceCents ?? null };
}

/** Licença individual (sem parceiro) viva neste MAC, se houver. */
const standaloneOf = (mac, transaction, lock = false) =>
  Activation.findOne({
    where: { mac, partnerId: null, status: { [Op.ne]: "revoked" } },
    // Com trava (dentro do fulfil) não há JOIN: FOR UPDATE não vale no lado opcional de um join. A licença é lida e travada à parte.
    ...(lock ? { transaction, lock: transaction.LOCK.UPDATE } : { include: [License] }),
  });

/**
 * Gera o Pix da licença anual para um MAC. A TV precisa já ter aberto o app (o MAC existe), como no cadastro de lista por link.
 * Só vende se o MAC NÃO tem licença individual em vigor (vencida = renovação, conta a partir do pagamento).
 */
export async function createLicenseCharge({ mac: macInput, email, ip }) {
  const provider = await getProvider();
  const mac = normalizeMac(macInput);
  if (!mac) throw new AppError(400, "INVALID_MAC", "MAC inválido. Use os 12 caracteres que aparecem na tela do DeltaTV.");
  const device = await Device.findOne({ where: { mac }, attributes: ["id"] });
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Não encontramos esta TV. Abra o DeltaTV nela e confira o MAC na tela inicial.");

  const current = await standaloneOf(mac);
  if (current?.License && isLiveLicense(current.License)) {
    throw new AppError(409, "ALREADY_LICENSED", `Esta TV já tem licença válida até ${fmtDate(current.License.expiresAt)}. Você poderá renovar quando ela vencer.`);
  }

  const months = LICENSE_SALE_MONTHS;
  const unitPriceCents = await priceOf(null, months);
  const now = new Date();
  const reusable = await PixCharge.findOne({
    where: {
      purpose: "license", mac, status: "pending", provider: provider.name, providerRef: { [Op.ne]: null }, payerEmail: email,
      expiresAt: { [Op.gt]: new Date(now.getTime() + REUSE_MIN_REMAINING_MS) }, amountCents: unitPriceCents,
    },
    include: withRefs, order: [["createdAt", "DESC"]],
  });
  if (reusable) return reusable; // duplo clique / reabrir a página: mesmo QR

  const pending = await PixCharge.count({ where: { purpose: "license", mac, status: "pending", expiresAt: { [Op.gt]: now } } });
  if (pending >= MAX_PENDING_PER_MAC) {
    throw new AppError(429, "TOO_MANY_PENDING", "Já existem Pix aguardando pagamento para esta TV. Pague um deles ou espere expirarem.");
  }

  const expiresAt = new Date(now.getTime() + env.pixExpirationMinutes * 60_000);
  const charge = await PixCharge.create({
    partnerId: null, purpose: "license", months, unitPriceCents, amountCents: unitPriceCents, mac, payerEmail: email,
    provider: provider.name, status: "pending", expiresAt,
  });
  try {
    const r = await provider.createCharge({
      id: charge.id, amountCents: unitPriceCents, description: `Licença DeltaTV ${months} meses - ${mac}`, expiresAt,
      payer: { email, name: email }, notificationUrl: webhookUrlFor(provider.name),
    });
    await charge.update({ providerRef: r.providerRef, qrCode: r.qrCode, qrCodeBase64: r.qrCodeBase64, ticketUrl: r.ticketUrl, expiresAt: r.expiresAt ?? expiresAt });
  } catch (e) {
    await charge.update({ status: "failed", error: String(e.message).slice(0, 500) }).catch(() => {});
    throw e;
  }
  await audit({
    actor: { type: "anonymous", id: null, ip }, action: "pix.create", entityType: "pix_charge", entityId: charge.id,
    metadata: { purpose: "license", amountCents: unitPriceCents, months, mac },
  });
  return reload(charge.id);
}

/** Estado de uma cobrança do site (o id é um UUID aleatório: quem tem o QR tem o id). Confirma no provedor mesmo sem webhook. */
export async function getLicenseCharge(id) {
  const charge = await PixCharge.findOne({ where: { id, purpose: "license" }, include: withRefs });
  if (!charge) throw notFound("Cobrança");
  return refreshIfPending(charge);
}

/**
 * Entrega da licença paga (dentro da transação do fulfil):
 *  - MAC com licença individual (vencida): renova a MESMA licença a partir de agora (ou do vencimento, se ainda vigente);
 *  - MAC sem licença: cria a licença anual da plataforma e ativa no MAC (aplica a lista por link que estiver pendente).
 * Qualquer AppError 4xx aqui manda a cobrança para "review" (dinheiro recebido, entrega impossível: o admin trata).
 */
async function fulfilLicenseSale(t, c) {
  const plan = await ensurePlan(c.months, { transaction: t });
  const now = new Date();
  const existing = await standaloneOf(c.mac, t, true);

  if (existing) {
    if (!existing.licenseId) throw new AppError(409, "INVALID_STATE", "A ativação deste dispositivo está inconsistente.");
    const lic = await License.findByPk(existing.licenseId, { transaction: t, lock: t.LOCK.UPDATE });
    if (["blocked", "suspended", "cancelled"].includes(lic.status)) {
      throw new AppError(409, "LICENSE_UNAVAILABLE", `A licença deste dispositivo está ${lic.status}. Trate manualmente.`);
    }
    const previous = lic.expiresAt;
    const base = lic.expiresAt && lic.expiresAt > now ? lic.expiresAt : now;
    const expiresAt = addLicenseMonthsUTC(base, c.months);
    await lic.update({ planId: plan.id, expiresAt, startsAt: lic.startsAt ?? now, isTrial: false, status: "active", statusReason: null }, { transaction: t });
    await Renewal.create({ licenseId: lic.id, planId: plan.id, previousExpiresAt: previous, newExpiresAt: expiresAt, createdBy: null }, { transaction: t });
    return { licenseId: lic.id, renewed: true };
  }

  const customer = await Customer.create({ name: c.payerEmail, email: c.payerEmail }, { transaction: t });
  const code = generateCode("LIC");
  const license = await License.create({
    codeHash: hashCode(code), codeLast4: code.slice(-4), planId: plan.id, customerId: customer.id, status: "active",
    startsAt: now, expiresAt: addLicenseMonthsUTC(now, c.months), maxDevices: 1, ownerPartnerId: null,
    notes: `Compra pelo site via Pix (${c.id.slice(0, 8)}) para ${c.mac}`,
  }, { transaction: t });
  await activateLicenseById({ licenseId: license.id, mac: c.mac, installationId: null, meta: { ip: null, userAgent: "pix-site" }, transaction: t });
  return { licenseId: license.id, renewed: false };
}
