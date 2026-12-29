/*
 * Renovação pelo app (TV).
 *
 * Quem pode: a função é ligada pelo admin/superadmin na rede de um Master principal e vale para TODA a árvore abaixo dele.
 * Cada conta da árvore cobra na PRÓPRIA conta (Mercado Pago ou InfinitePay configurados em Recebimentos), com a
 * tabela de preços dela. A TV só vê a oferta da revenda dona da TV (pela ativação da sessão; nunca por MAC enviado pelo app).
 *
 * Quando aparece: a mesma janela do aviso de vencimento da revenda ("dias antes", padrão 3), no dia e, depois de vencido, em toda abertura do app.
 * Planos: 1º o plano atual do cadastro do cliente (valor mensal da ficha, 1 mês); depois os da tabela (3, 6 e 12 meses).
 * Pagamento: QR na tela da TV (Pix copia e cola do Mercado Pago, ou o link da InfinitePay). O PNG do QR é servido numa URL
 * com chave aleatória (a TV não manda cabeçalho de login para imagens). A confirmação e a renovação são as mesmas do WhatsApp.
 *
 * Cobrança pelo painel ("Cobrar na TV"): a revenda escolhe o plano na ficha do cliente, o servidor gera o pagamento
 * (channel 'panel') e avisa a TV (aviso "renew-charge", só para a ativação daquela revenda). A TV pede a oferta e recebe
 * a cobrança pendente: abre direto a tela do QR. TV desligada: a cobrança aparece quando ela abrir o app (enquanto valer).
 */
import crypto from "node:crypto";
import QRCode from "qrcode";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { DEFAULT_EXPIRY_SETTINGS, makeExpiryNoticeKey } from "../clients/expiry-notice.rules.js";
import { daysUntil } from "../clients/client.rules.js";
import * as evo from "./evolution.client.js";
import * as ip from "./infinitepay.client.js";
import { broadcastDeviceHint, transportForActivation } from "../../realtime/device-channel.js";
import { decryptSecret } from "../../shared/crypto.js";
import * as clientSvc from "../clients/client.service.js";
import { lineExpiry, providerUrl } from "../revenda-pro/panel-renew.service.js";
import { panelWorking } from "../revenda-pro/network-stats.service.js";
import { alertPartner } from "../notifications/alerts.service.js";
import { trialReady } from "./trial-buy.service.js";
import { renewSettings, planOptions, mpOf, ipOf, checkRenewal, money, brDate, plural, digitsOf, PIX_MINUTES, noDueRenewal, todayIso } from "./renew.service.js";

const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const exec = (sql, replacements = {}) => sequelize.query(sql, { replacements });
const MAX_OPEN_PER_TV = 5;

/* ------------------------------------------------------------------ rede (liga/desliga e cobrança) */

/** Master principal (topo) da árvore de uma conta. */
export async function rootOf(partnerId) {
  const [r] = await q(`WITH RECURSIVE up AS (
      SELECT id, parent_partner_id, 0 AS depth FROM partners WHERE id = :partnerId
      UNION ALL SELECT p.id, p.parent_partner_id, up.depth + 1 FROM partners p JOIN up ON p.id = up.parent_partner_id WHERE up.depth < 20)
    SELECT p.id, p.name, p.app_renew_enabled AS enabled, p.app_renew_fee_cents AS "feeCents"
    FROM up JOIN partners p ON p.id = up.id WHERE up.parent_partner_id IS NULL LIMIT 1`, { partnerId });
  return r || null;
}

/** Contas da árvore que contam na cobrança: o Master principal e as revendas abaixo com painel pago (testes não contam). */
export async function treeAccounts(rootId) {
  const [r] = await q(`WITH RECURSIVE down AS (
      SELECT id, 0 AS depth FROM partners WHERE id = :rootId
      UNION ALL SELECT p.id, down.depth + 1 FROM partners p JOIN down ON p.parent_partner_id = down.id WHERE down.depth < 20)
    SELECT count(*) FILTER (WHERE p.id = :rootId OR (p.panel_plan = 'paid' AND p.status <> 'deleted'))::int AS n
    FROM down JOIN partners p ON p.id = down.id`, { rootId });
  return Number(r?.n || 0);
}

/** Quanto a renovação pelo app soma na mensalidade do Master principal (0 quando desligada ou para contas abaixo). */
export async function appRenewAddon(partner) {
  if (!partner || partner.parentPartnerId || !partner.appRenewEnabled) return { enabled: !!partner?.appRenewEnabled, accounts: 0, feeCents: 0, addonCents: 0 };
  const feeCents = Number(partner.appRenewFeeCents) || 0;
  const accounts = await treeAccounts(partner.id);
  return { enabled: true, accounts, feeCents, addonCents: feeCents * accounts };
}

/** Admin/superadmin liga ou desliga na rede de um Master principal. */
/** Garante que a conta é do painel Revenda Pro e, para Admin de rede, que é da rede dele. */
async function accountFor(rootId, ownerAdminId) {
  const [p] = await q(`SELECT id, name, parent_partner_id AS "parentId", owner_admin_id AS "ownerAdminId", panel_plan AS "panelPlan",
      app_renew_fee_cents AS "feeCents" FROM partners WHERE id = :rootId AND status <> 'deleted'`, { rootId });
  if (!p || !p.panelPlan || (ownerAdminId !== undefined && p.ownerAdminId !== ownerAdminId)) throw new AppError(404, "NOT_FOUND", "Conta não encontrada.");
  return p;
}

export async function getNetworkAppRenew(rootId, ownerAdminId) {
  const p = await accountFor(rootId, ownerAdminId);
  return { ...(await networkAppRenewView(rootId)), topAccount: !p.parentId };
}

export async function setNetworkAppRenew(rootId, { enabled, feeCents }, actor, ownerAdminId) {
  const p = await accountFor(rootId, ownerAdminId);
  if (p.parentId) throw new AppError(422, "NOT_TOP_ACCOUNT", "A renovação pelo app é ligada na rede do Master principal e vale para toda a árvore dele.");
  const fee = feeCents ?? p.feeCents;
  if (enabled && !(Number(fee) >= 0)) throw new AppError(422, "FEE_REQUIRED", "Informe o valor por conta que entra na mensalidade.");
  await exec(`UPDATE partners SET app_renew_enabled = :enabled, app_renew_fee_cents = :fee, app_renew_changed_at = now(), app_renew_changed_by = :by, updated_at = now() WHERE id = :rootId`,
    { rootId, enabled: !!enabled, fee: fee ?? null, by: actor?.id || null });
  await audit({ actor, action: enabled ? "revenda.app_renew.enable" : "revenda.app_renew.disable", entityType: "partner", entityId: rootId,
    metadata: { feeCents: fee ?? null, accounts: await treeAccounts(rootId) } });
  return { ...(await networkAppRenewView(rootId)), topAccount: true };
}

export async function networkAppRenewView(rootId) {
  const [p] = await q(`SELECT app_renew_enabled AS enabled, app_renew_fee_cents AS "feeCents", app_renew_changed_at AS "changedAt" FROM partners WHERE id = :rootId`, { rootId });
  const accounts = await treeAccounts(rootId);
  return { enabled: !!p?.enabled, feeCents: p?.feeCents ?? null, changedAt: p?.changedAt || null, accounts, addonCents: p?.enabled ? (Number(p.feeCents) || 0) * accounts : 0 };
}

/** Para o Revenda Pro mostrar a situação (qualquer nível da árvore). */
export async function appRenewStatusFor(partnerId) {
  const root = await rootOf(partnerId);
  return { enabled: !!root?.enabled };
}

/* ------------------------------------------------------------------ oferta para a TV */

async function contextOf(activationId) {
  const [row] = await q(`SELECT a.id AS "activationId", a.partner_id AS "partnerId", upper(trim(a.mac)) AS mac,
      c.id AS "clientId", c.name, c.phone, c.price_cents AS "priceCents", to_char(c.due_date, 'YYYY-MM-DD') AS "dueDate", c.is_trial AS "isTrial", c.trial_ends_at AS "trialEndsAt",
      s.days_before AS "daysBefore", s.delivery_mode AS "deliveryMode", a.provider_id AS "providerId", a.credentials_enc AS enc,
      b.id AS "botId", b.settings, b.mp_token_enc IS NOT NULL AS "hasMp", p.name AS "partnerName"
    FROM activations a
    JOIN partners p ON p.id = a.partner_id
    LEFT JOIN reseller_clients c ON c.partner_id = a.partner_id AND upper(trim(c.mac)) = upper(trim(a.mac))
    LEFT JOIN reseller_expiry_notice_settings s ON s.partner_id = a.partner_id
    LEFT JOIN whatsapp_bots b ON b.partner_id = a.partner_id
    WHERE a.id = :activationId AND a.status = 'active' LIMIT 1`, { activationId });
  return row || null;
}

/**
 * TV sem vencimento na ficha (ou sem ficha): vale o que o servidor IPTV informa, e só quando a lista já venceu.
 * Lido no máximo a cada 10 minutos por TV; servidor fora do ar não atrasa nem mostra nada.
 */
const lineRead = new Map();
async function expiredOnServer(ctx) {
  const hit = lineRead.get(ctx.activationId);
  if (hit && Date.now() - hit.at < LINE_TTL()) return hit.day;
  let day = null;
  try {
    const c = JSON.parse(decryptSecret(ctx.enc));
    const until = await lineExpiry(await providerUrl(ctx.partnerId, ctx.providerId), c.username, c.password);
    if (until && until * 1000 < Date.now()) day = new Date(until * 1000).toLocaleDateString("en-CA", { timeZone: "America/Fortaleza" });
  } catch { /* lista por link ou acesso ilegível */ }
  if (lineRead.size > 5000) lineRead.clear();
  lineRead.set(ctx.activationId, { at: Date.now(), day });
  return day;
}
const LINE_TTL = () => (process.env.NODE_ENV === "test" ? 0 : 600_000);

/** Vai cobrar uma TV sem ficha ou sem vencimento: grava antes o vencimento lido no servidor, para a renovação ter onde contar. */
async function cardForExpired(ctx, dueDate) {
  if (ctx.clientId) await clientSvc.updateClient({ partnerId: ctx.partnerId, id: ctx.clientId, actor: null, input: { dueDate } });
  else await clientSvc.createClient({ partnerId: ctx.partnerId, actor: null, input: { mac: ctx.mac, name: `TV ${ctx.mac}`, dueDate } });
  return contextOf(ctx.activationId);
}

/** Recebe pela conta da revenda? Mercado Pago com token, ou InfinitePay com InfiniteTag. */
function paymentReady(ctx) {
  const rs = renewSettings({ settings: ctx.settings });
  if (rs.provider === "infinitepay") return ip.validHandle(rs.ipHandle) ? "infinitepay" : null;
  return ctx.hasMp ? "mercadopago" : null;
}

/** Planos na ordem pedida: o plano atual do cadastro (1 mês pelo valor da ficha) e depois os períodos da tabela. */
export function appPlanOptions(settings, client) {
  const table = planOptions({ ...settings }, null);
  const out = [];
  if (client?.priceCents > 0) out.push({ months: 1, cents: client.priceCents, current: true });
  for (const o of table) if (!(o.months === 1 && out.length)) out.push({ months: o.months, cents: o.cents, current: false });
  return out;
}

export async function offerFor(activationId, { launchId, window = true } = {}) {
  const none = { visible: false };
  const ctx = await contextOf(activationId);
  if (!ctx) return none;
  const root = await rootOf(ctx.partnerId);
  if (!root?.enabled) return none;
  if (!(await panelWorking(ctx.partnerId))) return none; // painel da revenda vencido ou bloqueado: pagar não devolveria o acesso
  // Cobrança enviada pela revenda ("Cobrar na TV") ainda aberta: a TV abre direto no QR, fora da janela do vencimento.
  if (window) {
    const [pc] = await q(`SELECT id FROM whatsapp_renewals WHERE activation_id = :activationId AND channel = 'panel' AND status = 'pending'
        AND expires_at > now() + interval '1 minute' ORDER BY created_at DESC LIMIT 1`, { activationId });
    if (pc) {
      const charge = await chargeView(pc.id);
      return { visible: true, title: "Sua revenda enviou a cobrança", message: `Renovação de ${charge.period}: ${charge.amount}.`,
        key: `charge:${pc.id}`, provider: charge.provider, charge, options: [] };
    }
  }
  const provider = paymentReady(ctx);
  if (!provider) return none;
  const lineDue = ctx.dueDate ? null : await expiredOnServer(ctx);
  if (lineDue) ctx.dueDate = lineDue;
  if (!ctx.dueDate) return none;
  const days = daysUntil(ctx.dueDate);
  const daysBefore = Number(ctx.daysBefore ?? DEFAULT_EXPIRY_SETTINGS.daysBefore);
  if (days === null || (window && days > daysBefore && !ctx.isTrial)) return none; // ainda longe do vencimento
  const options = appPlanOptions(renewSettings({ settings: ctx.settings }), ctx);
  if (!options.length) return none;
  const due = brDate(ctx.dueDate);
  const expired = days < 0 || !!lineDue || trialOver(ctx);
  const message = ctx.isTrial ? trialText(ctx) : days > 1 ? `Seu pacote vence em ${days} dias (${due}).` : days === 1 ? `Seu pacote vence amanhã (${due}).`
    : days === 0 && !lineDue ? "Seu pacote vence hoje." : `Seu pacote venceu em ${due}.`;
  return {
    visible: true, title: ctx.isTrial ? "Gostou do teste? Continue assistindo" : "Deseja renovar seu pacote hoje?", message, dueDate: ctx.dueDate, daysLeft: days, expired, provider,
    // Vencida: em toda abertura do app. Antes de vencer: a regra do aviso (1 vez por dia, ou a cada abertura se a revenda escolheu assim).
    key: makeExpiryNoticeKey({ activationId, dueDate: ctx.dueDate, daysLeft: days, deliveryMode: expired ? "every_open" : ctx.deliveryMode || "daily", launchId }),
    options: optionViews(options),
  };
}

const trialOver = (c) => !!(c.isTrial && c.trialEndsAt && new Date(c.trialEndsAt) <= new Date());
function trialText({ trialEndsAt }) {
  const end = trialEndsAt ? new Date(trialEndsAt) : null;
  if (end && end <= new Date()) return "Seu teste grátis terminou. Assine e volte a assistir com o mesmo acesso.";
  const when = end ? end.toLocaleString("pt-BR", { timeZone: "America/Fortaleza", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).replace(",", " às") : "";
  return `Seu teste grátis ${when ? `vai até ${when}` : "está valendo"}. Assine agora e continue sem trocar nada.`;
}

const optionViews = (options) => options.map((o, i) => ({ index: i, months: o.months, amountCents: o.cents, amount: money(o.cents), current: o.current,
  label: o.current ? `Plano atual · ${plural(o.months)}` : plural(o.months) }));

/* ------------------------------------------------------------------ cobrança */

export async function createAppCharge(activationId, optionIndex, { channel = "app", custom = null, confirmNoDue = false } = {}) {
  let ctx = await contextOf(activationId);
  // Pela TV: só na janela do vencimento. Pelo painel: a revenda cobra quando quiser, mesmo sem vencimento ou preço na ficha.
  const offer = channel === "panel" ? await panelOffer(ctx) : ctx ? await offerFor(activationId) : null;
  if (!offer?.visible || offer.charge) throw new AppError(422, "RENEW_UNAVAILABLE", "A renovação pelo app não está disponível agora. Fale com a sua revenda.");
  // Valor digitado pela revenda (só pelo painel): quantos meses renova e quanto cobra.
  const opt = channel === "panel" && custom ? { months: custom.months, amountCents: custom.amountCents } : offer.options[optionIndex];
  if (!opt) throw new AppError(422, "RENEW_BAD_OPTION", "Escolha um dos planos da lista.");
  // Cliente em teste, pela TV: só cobra se o painel conseguir oficializar o usuário dele. A revenda é avisada quando não dá.
  if (channel === "app" && ctx.isTrial) {
    const ready = await trialReady(ctx.partnerId, ctx.mac, opt.months);
    if (!ready.ok) {
      await alertPartner(ctx.partnerId, { kind: "whatsapp", severity: "important", title: "Cliente em teste quer assinar", key: `trial-buy:${ctx.clientId}:${todayIso()}`, link: "#/clientes",
        message: `${ctx.name || ctx.mac} tentou assinar ${plural(opt.months)} (${money(opt.amountCents)}) pela TV${ready.username ? `. Usuário do teste: ${ready.username}` : ""}. Não cobrei sozinho porque ${ready.reason}`.slice(0, 600) });
      throw new AppError(422, "TRIAL_NOT_READY", "Já avisamos a sua revenda que você quer assinar. Ela vai falar com você para liberar o plano.");
    }
  }
  if (channel === "app" && !(ctx.clientId && ctx.dueDate)) {
    try { ctx = await cardForExpired(ctx, offer.dueDate); } catch (e) { console.warn("[renovação na TV] ficha:", e.message); throw new AppError(422, "RENEW_UNAVAILABLE", "A renovação pelo app não está disponível agora. Fale com a sua revenda."); }
  }
  // Sem vencimento no cadastro (só acontece pelo painel): a revenda confirma, e a renovação conta de hoje.
  const until = ctx.dueDate ? null : noDueRenewal(opt.months);
  if (until && !confirmNoDue) throw new AppError(409, "CLIENT_NO_DUE_DATE", `Este cliente está sem vencimento. Confirme para contar de hoje (${brDate(todayIso())}) e renovar até ${brDate(until)}, ou cadastre o vencimento.`);
  const [{ n }] = await q(`SELECT count(*)::int AS n FROM whatsapp_renewals WHERE activation_id = :activationId AND channel = 'app' AND status = 'pending' AND created_at > now() - interval '1 hour'`, { activationId });
  // Mesmo plano já aberto e válido: reaproveita (cliente apertou de novo / reabriu a tela).
  const [open] = await q(`SELECT id FROM whatsapp_renewals WHERE activation_id = :activationId AND status = 'pending' AND months = :months AND amount_cents = :cents
      AND channel = :channel AND renewed_until IS NOT DISTINCT FROM CAST(:until AS date) AND expires_at > now() + interval '2 minutes' ORDER BY created_at DESC LIMIT 1`, { activationId, months: opt.months, cents: opt.amountCents, channel, until });
  if (open) return chargeView(open.id);
  // Limite só para o cliente na TV. A revenda pode refazer a cobrança: a TV mostra sempre a mais nova (e o painel já limita por minuto).
  if (channel === "app" && n >= MAX_OPEN_PER_TV) throw new AppError(429, "RENEW_TOO_MANY", "Muitos pagamentos abertos. Pague o último QR ou tente de novo daqui a pouco.");

  const secret = crypto.randomBytes(24).toString("hex");
  const qrKey = crypto.randomBytes(18).toString("hex");
  const [row] = await q(`INSERT INTO whatsapp_renewals (partner_id, bot_id, client_id, phone, mac, client_name, months, amount_cents, status, webhook_secret,
      provider, channel, activation_id, qr_key, renewed_until)
    VALUES (:partnerId, :botId, :clientId, :phone, :mac, :name, :months, :cents, 'pending', :secret, :provider, :channel, :activationId, :qrKey, CAST(:until AS date)) RETURNING id`,
  { partnerId: ctx.partnerId, botId: ctx.botId, clientId: ctx.clientId, phone: ctx.phone || null, mac: ctx.mac, name: ctx.name || null,
    months: opt.months, cents: opt.amountCents, secret, provider: offer.provider, activationId, qrKey, channel, until });
  const description = `Renovação ${plural(opt.months)} - ${ctx.partnerName || "assinatura"}`;
  const notify = `${evo.webhookBase()}/api/v1/whatsapp/pix/${row.id}/${secret}`;
  try {
    if (offer.provider === "infinitepay") {
      const acc = await ipOf(ctx.botId);
      if (!acc) throw new AppError(422, "RENEW_RECONNECT", "Informe de novo a InfiniteTag em Recebimentos.");
      const link = await ip.createLink({ handle: acc.handle, apiKey: acc.apiKey, orderNsu: row.id, cents: opt.amountCents, description, webhookUrl: notify,
        customer: { name: ctx.name || "", phone: digitsOf(ctx.phone) ? `55${digitsOf(ctx.phone)}` : "" }, validHours: 2 });
      await exec(`UPDATE whatsapp_renewals SET pay_url = :url, ip_slug = COALESCE(:slug, ip_slug), expires_at = now() + interval '2 hours', updated_at = now() WHERE id = :id`,
        { id: row.id, url: link.url, slug: link.slug });
    } else {
      const mp = await mpOf(ctx.botId);
      if (!mp) throw new AppError(422, "RENEW_RECONNECT", "Não consegui ler o Access Token salvo. Conecte o Mercado Pago de novo em Recebimentos.");
      const expiresAt = new Date(Date.now() + PIX_MINUTES * 60_000);
      const charge = await mp.createCharge({ id: row.id, amountCents: opt.amountCents, expiresAt, description,
        payer: { email: `tv${String(ctx.mac || "").replace(/[^0-9A-F]/gi, "").toLowerCase() || row.id.slice(0, 8)}@pagamentos.deltatv.com.br`, name: ctx.name || "Cliente" },
        notificationUrl: notify });
      await exec(`UPDATE whatsapp_renewals SET mp_payment_id = :ref, qr_code = :qr, expires_at = :exp, updated_at = now() WHERE id = :id`,
        { id: row.id, ref: charge.providerRef, qr: charge.qrCode, exp: charge.expiresAt || expiresAt });
    }
  } catch (e) {
    await exec(`UPDATE whatsapp_renewals SET status = 'failed', error = :e, updated_at = now() WHERE id = :id`, { id: row.id, e: String(e.message || "").slice(0, 300) });
    if (channel === "panel") throw panelPaymentError(e, offer.provider); // a revenda precisa saber o que corrigir
    throw new AppError(502, "RENEW_PAYMENT_FAILED", "Não foi possível gerar o pagamento agora. Tente de novo em instantes ou fale com a sua revenda.");
  }
  return chargeView(row.id);
}

async function chargeView(id) {
  const [r] = await q(`SELECT id, status, provider, months, amount_cents AS "amountCents", qr_code AS "qrCode", pay_url AS "payUrl", qr_key AS "qrKey",
      expires_at AS "expiresAt", to_char(renewed_until, 'YYYY-MM-DD') AS "renewedUntil", line_status AS "lineStatus", paid_at > now() - interval '2 minutes' AS "justPaid" FROM whatsapp_renewals WHERE id = :id`, { id });
  if (!r) throw new AppError(404, "NOT_FOUND", "Pagamento não encontrado.");
  // Pago, mas a linha ainda está sendo renovada ou criada: a TV espera mais um pouco para mostrar o resultado certo.
  if (r.status === "paid" && !r.lineStatus && r.justPaid) r.status = "pending";
  return {
    id: r.id, status: r.status, provider: r.provider, months: r.months, amount: money(r.amountCents), amountCents: r.amountCents,
    period: plural(r.months), expiresAt: r.expiresAt,
    // Para celular/tablet: não dá para ler o QR da própria tela, então o app oferece copiar o Pix ou abrir o link.
    pixCode: r.qrCode || null, payUrl: r.payUrl || null,
    // A TV carrega a imagem pela URL (sem cabeçalho de login): a chave aleatória faz o papel da senha.
    qrUrl: `${evo.webhookBase()}/api/v1/client/renew/${r.id}/qr.png?k=${r.qrKey}`,
    hint: r.provider === "infinitepay" ? "Aponte a câmera do celular para o QR e pague com Pix (ou cartão)." : "Abra o app do seu banco, escolha Pix › Ler QR code e aponte para a tela.",
    ...(r.status === "paid" ? { renewedUntil: r.renewedUntil, message: r.lineStatus === "queued" ? "Pagamento recebido! Estamos renovando o seu acesso. Obrigado!" : r.lineStatus !== "renewed" ? "Já chamamos o atendente para finalizar a liberação do seu acesso. Ele vai falar com você em breve. Obrigado!" : r.renewedUntil ? `Renovado até ${brDate(r.renewedUntil)}. Obrigado!` : "Pagamento recebido! A revenda vai concluir a renovação." } : {}),
  };
}

/** Status para a TV (só da própria ativação). Confere no provedor enquanto pendente. */
export async function appChargeStatus(activationId, id) {
  const [r] = await q(`SELECT id, status FROM whatsapp_renewals WHERE id = :id AND activation_id = :activationId AND channel IN ('app', 'panel')`, { id, activationId });
  if (!r) throw new AppError(404, "NOT_FOUND", "Pagamento não encontrado.");
  if (r.status === "pending") await checkRenewal(id).catch(() => null);
  return chargeView(id);
}

/** PNG do QR (Pix copia e cola ou link da InfinitePay). Só com a chave certa; nunca expõe outra cobrança. */
export async function qrPng(id, key) {
  if (!/^[0-9a-f-]{36}$/i.test(id) || !/^[0-9a-f]{36}$/i.test(String(key || ""))) return null;
  const [r] = await q(`SELECT qr_code AS "qrCode", pay_url AS "payUrl", qr_key AS "qrKey", status FROM whatsapp_renewals WHERE id = :id AND channel IN ('app', 'panel')`, { id });
  if (!r?.qrKey || r.qrKey.length !== key.length || !crypto.timingSafeEqual(Buffer.from(r.qrKey), Buffer.from(key))) return null;
  const text = r.qrCode || r.payUrl;
  if (!text) return null;
  return QRCode.toBuffer(text, { type: "png", errorCorrectionLevel: "M", margin: 2, width: 420, color: { dark: "#000000", light: "#ffffff" } });
}

/* ------------------------------------------------------------------ "Cobrar na TV" (painel da revenda) */

/** Erro do provedor em palavras que dizem à revenda o que fazer (nunca inclui token). */
function panelPaymentError(e, provider) {
  if (e instanceof AppError && e.code !== "PIX_PROVIDER_ERROR") return e; // já vem com o motivo (sem rede, InfiniteTag, API Key…)
  if (provider === "infinitepay") return new AppError(502, "RENEW_PAYMENT_FAILED", "A InfinitePay não gerou o pagamento agora. Tente de novo em instantes.");
  return new AppError(502, "RENEW_PAYMENT_FAILED", "O Mercado Pago recusou a cobrança. Confira em Recebimentos se o Access Token é o de produção e se a conta tem uma chave Pix cadastrada.");
}

/** Cobrança pelo painel: não depende do vencimento, e sem preço cadastrado a revenda ainda pode digitar o valor. */
async function panelOffer(ctx) {
  const provider = ctx?.clientId ? paymentReady(ctx) : null;
  if (!provider || !(await rootOf(ctx.partnerId))?.enabled) return null;
  return { visible: true, provider, options: optionViews(appPlanOptions(renewSettings({ settings: ctx.settings }), ctx)) };
}

// Todos os cadastros (aparelhos) do mesmo cliente: a cobrança pode abrir em qualquer TV dele.
const SAME_CLIENT = `SELECT m.id, m.mac FROM reseller_clients c JOIN reseller_clients m ON m.partner_id = c.partner_id
    AND (m.id = c.id OR (c.group_id IS NOT NULL AND m.group_id = c.group_id)) WHERE c.id = :clientId AND c.partner_id = :partnerId`;

/** Cliente da PRÓPRIA revenda e a TV que vai mostrar o QR: uma ligada, se houver; senão a da ficha; senão outra do cliente. */
async function panelTarget(partnerId, clientId) {
  const [c] = await q(`SELECT c.id, c.name, upper(trim(c.mac)) AS mac FROM reseller_clients c WHERE c.id = :clientId AND c.partner_id = :partnerId`, { clientId, partnerId });
  if (!c) throw new AppError(404, "NOT_FOUND", "Cliente não encontrado.");
  const tvs = await q(`SELECT a.id, a.status, upper(trim(a.mac)) AS mac FROM activations a
      WHERE a.partner_id = :partnerId AND a.status <> 'revoked' AND upper(trim(a.mac)) IN (SELECT upper(trim(x.mac)) FROM (${SAME_CLIENT}) x)
      ORDER BY (upper(trim(a.mac)) = :mac) DESC, a.updated_at DESC`, { partnerId, clientId, mac: c.mac });
  const active = tvs.filter((a) => a.status === "active");
  const tv = active.find((a) => transportForActivation(a.id).connected) || active[0];
  return { client: c, activationId: tv?.id || null, blocked: !tv && tvs.length > 0 };
}

/** O que a revenda vê antes de cobrar: se pode, por quê não, e os planos (1º o do cadastro). */
export async function panelChargeOptions(partnerId, clientId) {
  const { client, activationId, blocked } = await panelTarget(partnerId, clientId);
  const root = await rootOf(partnerId);
  const base = { clientId: client.id, name: client.name, enabled: !!root?.enabled, online: activationId ? !!transportForActivation(activationId).connected : false };
  if (!root?.enabled) return { ...base, ready: false, reason: "A renovação pelo app não está ligada na sua rede. Fale com o seu Master/administrador." };
  if (blocked) return { ...base, ready: false, reason: "A TV deste cliente está bloqueada e não abre a tela de pagamento. Desbloqueie a TV e cobre de novo." };
  if (!activationId) return { ...base, ready: false, reason: "Este cliente não tem uma TV ativa com a sua lista." };
  const ctx = await contextOf(activationId);
  const offer = await panelOffer(ctx);
  if (!offer) return { ...base, ready: false, reason: "Conecte o Mercado Pago ou a InfinitePay em Recebimentos para receber." };
  const [open] = await q(`SELECT id FROM whatsapp_renewals WHERE partner_id = :partnerId AND client_id IN (SELECT x.id FROM (${SAME_CLIENT}) x)
      AND channel = 'panel' AND status = 'pending' AND expires_at > now() + interval '1 minute' ORDER BY created_at DESC LIMIT 1`, { partnerId, clientId });
  return { ...base, ready: true, noDueDate: !ctx.dueDate, today: todayIso(), options: offer.options, open: open ? await chargeView(open.id) : null };
}

/** Aparelho da ativação: o aviso vai pelo aparelho, assim chega também na conexão pelo MAC aberta antes de a lista existir. */
async function deviceOf(activationId) {
  const [a] = await q("SELECT device_id AS \"deviceId\" FROM activations WHERE id = :activationId", { activationId });
  return a?.deviceId || null;
}

/** Gera a cobrança e manda a TV abrir o QR na hora (se estiver ligada). */
export async function panelCharge(partnerId, clientId, optionIndex, actor, custom = null, confirmNoDue = false) {
  const info = await panelChargeOptions(partnerId, clientId);
  if (!info.ready) throw new AppError(422, "RENEW_UNAVAILABLE", info.reason);
  const { activationId } = await panelTarget(partnerId, clientId);
  if (!activationId) throw new AppError(422, "RENEW_UNAVAILABLE", "Este cliente não tem uma TV ativa com a sua lista.");
  const charge = await createAppCharge(activationId, optionIndex, { channel: "panel", custom, confirmNoDue });
  broadcastDeviceHint({ topic: "renew-charge", activationId, partnerId, deviceId: await deviceOf(activationId) });
  await audit({ actor, action: "revenda.app_renew.charge", entityType: "reseller_client", entityId: clientId,
    metadata: { partnerId, chargeId: charge.id, months: charge.months, amountCents: charge.amountCents, custom: !!custom } }).catch(() => null);
  return { ...charge, online: !!transportForActivation(activationId).connected };
}

/** Status para o painel (só da própria revenda). */
export async function panelChargeStatus(partnerId, clientId, id) {
  const [r] = await q(`SELECT r.id, r.status FROM whatsapp_renewals r
      WHERE r.id = :id AND r.partner_id = :partnerId AND r.client_id IN (SELECT x.id FROM (${SAME_CLIENT}) x) AND r.channel = 'panel'`, { id, partnerId, clientId });
  if (!r) throw new AppError(404, "NOT_FOUND", "Pagamento não encontrado.");
  if (r.status === "pending") await checkRenewal(id).catch(() => null);
  const view = await chargeView(id);
  const [l] = view.status === "paid" ? await q(`SELECT line_status AS status, line_error AS error FROM whatsapp_renewals WHERE id = :id`, { id }) : [];
  // Quem lê aqui é a revenda: diz o que falta fazer no painel IPTV.
  if (l?.status === "queued") return { ...view, message: `Pagamento recebido. ${l.error || "Na fila do Sigma."}` };
  return l && l.status !== "renewed" ? { ...view, message: `Pagamento recebido, mas a linha não foi renovada sozinha. ${l.error || "Renove no painel IPTV."}` } : view;
}

/** Revenda cancela a cobrança aberta: a TV fecha a tela no próximo aviso/consulta. */
export async function panelChargeCancel(partnerId, clientId, id, actor) {
  const [r] = await q(`UPDATE whatsapp_renewals r SET status = 'expired', error = 'cancelada pela revenda', updated_at = now()
      WHERE r.id = :id AND r.partner_id = :partnerId AND r.client_id IN (SELECT x.id FROM (${SAME_CLIENT}) x)
      AND r.channel = 'panel' AND r.status = 'pending' RETURNING r.activation_id AS "activationId"`, { id, partnerId, clientId });
  if (!r) throw new AppError(409, "RENEW_NOT_OPEN", "Esta cobrança não está mais aberta.");
  if (r.activationId) broadcastDeviceHint({ topic: "renew-charge", activationId: r.activationId, partnerId, deviceId: await deviceOf(r.activationId) });
  await audit({ actor, action: "revenda.app_renew.charge_cancel", entityType: "reseller_client", entityId: clientId, metadata: { partnerId, chargeId: id } }).catch(() => null);
  return { ok: true };
}
