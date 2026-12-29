/*
 * Renovação pelo WhatsApp (Revenda Pro).
 *
 * Conversa: cliente manda "5" / "renovar" → o bot acha a assinatura pelo número do WhatsApp (ou pelo MAC da TV) →
 * mostra os planos (1, 3, 6 e 12 meses, preços da revenda) → cobra NA CONTA DA REVENDA: Pix copia e cola do Mercado Pago, ou
 * link do Checkout InfinitePay (Pix ou cartão; o aviso da InfinitePay é conferido na API dela) →
 * quando o Pix cai (aviso do Mercado Pago ou conferência a cada minuto), renova sozinho:
 *   - o vencimento do cliente no DeltaTV (ficha do Revenda Pro; a TV recebe o aviso de vencimento novo);
 *   - a linha no painel IPTV, quando o DNS tem a renovação configurada (panel-renew.service.js); senão a revenda recebe o aviso para renovar à mão.
 * Lembrete (opcional, ligado pela revenda): 1 mensagem por vencimento, X dias antes, só das 9h às 20h.
 *
 * Segurança: o Access Token do Mercado Pago fica criptografado e nunca volta para o navegador; o pagamento só conta se o
 * Mercado Pago confirmar "approved" com o valor certo e a referência desta renovação; a renovação é aplicada uma vez só.
 */
import crypto from "node:crypto";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { decryptSecret, encryptSecret } from "../../shared/crypto.js";
import { normalizeMac } from "../../shared/mac.js";
import { alertPartner } from "../notifications/alerts.service.js";
import { createMercadoPago } from "../pix/providers/mercadopago.js";
import { broadcastExpiryForClient } from "../clients/expiry-notice.service.js";
import { renewLine } from "../revenda-pro/panel-renew.service.js";
import { cancelQueued, linesOf } from "../revenda-pro/sigma-fila.service.js";
import { STATE_SQL, panelWorking } from "../revenda-pro/network-stats.service.js";
import { MAYBE_MADE, recreateLine } from "../revenda-pro/panel-recreate.service.js";
import { trialOfPhone, trialReady } from "./trial-buy.service.js";
import * as ip from "./infinitepay.client.js";
import * as evo from "./evolution.client.js";
import { say, jidOf, formatPhone } from "./send.js";

const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const exec = (sql, replacements = {}) => sequelize.query(sql, { replacements });
const TZ = "America/Fortaleza";
export const PERIODS = [1, 3, 6, 12];
const FLOW_MINUTES = 30;
const dayOf = (v) => (!v ? null : typeof v === "string" ? v.slice(0, 10) : new Date(v).toISOString().slice(0, 10));
// O Mercado Pago recusa Pix com validade menor que 30 minutos; a folga cobre o tempo de envio e diferença de relógio.
export const PIX_MINUTES = 35;
// Só para testes automáticos: MP_API_BASE aponta para um Mercado Pago falso. Em produção fica vazio.
const MP_BASE = () => (process.env.NODE_ENV !== "production" && process.env.MP_API_BASE) || "https://api.mercadopago.com";
const mpFetch = (url, opts) => globalThis.fetch(String(url).replace("https://api.mercadopago.com", MP_BASE()), opts);

/* Textos da renovação que a revenda pode trocar (tela WhatsApp → Mensagens). Variáveis entre chaves. */
export const RENEW_TEXTS = {
  renewPlans: "📺 *{assinatura}* (TV final {tv}) {situacao}.\n\nEscolha o período:\n\n{planos}\n\nMande só o número. Para voltar, digite *menu*.",
  renewPix: "💳 *Pix para renovar {periodo}*\nValor: *{valor}*\n\nCopie o código da próxima mensagem e pague no app do seu banco (*Pix copia e cola*). Vale por 30 minutos.\n\nAssim que o pagamento cair, eu renovo e te aviso aqui ✅",
  renewLink: "💳 *Pagamento da renovação de {periodo}*\nValor: *{valor}*\n\nToque no link abaixo e pague com *Pix* (ou cartão). Vale por 24 horas.\n\nAssim que o pagamento cair, eu renovo e te aviso aqui ✅",
  renewPaid: "✅ *Pagamento recebido!*\n\nSua assinatura foi renovada por {periodo}, até *{vencimento}*. Obrigado! 😊",
  renewReminder: "Olá{nome}! 👋 Passando para lembrar que a sua assinatura da *{revenda}* vence em *{vencimento}*.\n\nPara renovar agora pelo Pix, responda *5*. 😉",
};
const textOf = (bot, key) => { const v = bot?.settings?.[key]; return typeof v === "string" && v.trim() ? v : RENEW_TEXTS[key]; };
const fillText = (t, vars) => String(t).replace(/\{(\w+)\}/g, (m, k) => (vars[k] ?? m));

export const RENEW_DEFAULTS = { enabled: false, prices: {}, reminder: false, reminderDays: 2, provider: "mercadopago", ipHandle: "" };
export const renewSettings = (bot) => ({ ...RENEW_DEFAULTS, ...(bot?.settings?.renew || {}) });

export const money = (cents) => (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" }).replace(/\s/g, " ");
export const brDate = (iso) => (iso ? new Date(`${String(iso).slice(0, 10)}T12:00:00Z`).toLocaleDateString("pt-BR", { timeZone: "UTC" }) : "");
/** Hoje no fuso das revendas (AAAA-MM-DD). */
export const todayIso = () => new Date().toLocaleDateString("en-CA", { timeZone: TZ });
/** Cliente sem vencimento cobrado pelo painel: conta de hoje, 30 dias por mês cobrado. */
export const DAYS_PER_MONTH = 30;
export const noDueRenewal = (months, from = todayIso()) =>
  new Date(Date.parse(`${from}T12:00:00Z`) + months * DAYS_PER_MONTH * 86_400_000).toISOString().slice(0, 10);
export const plural = (m) => (m === 1 ? "1 mês" : `${m} meses`);

/* ------------------------------------------------------------------ quem é o cliente */

export const digitsOf = (p) => {
  let d = String(p || "").replace(/\D/g, "");
  if (d.length >= 12 && d.startsWith("55")) d = d.slice(2);
  return d;
};
/** Mesmo número? Compara DDD + últimos 8 dígitos (com ou sem o 9 da frente). */
export function samePhone(a, b) {
  const x = digitsOf(a); const y = digitsOf(b);
  if (x.length < 8 || y.length < 8) return false;
  if (x.slice(-8) !== y.slice(-8)) return false;
  if (x.length >= 10 && y.length >= 10) return x.slice(0, 2) === y.slice(0, 2);
  return true;
}

const CLIENT_COLS = `id, trim(mac) AS mac, name, phone, price_cents AS "priceCents", to_char(due_date, 'YYYY-MM-DD') AS "dueDate", is_trial AS "isTrial"`;

export async function clientsByPhone(partnerId, phone) {
  const d = digitsOf(phone);
  if (d.length < 8) return [];
  // cliente com vários aparelhos aparece uma vez (a linha principal; o vencimento é o mesmo em todos)
  const rows = await q(`SELECT ${CLIENT_COLS} FROM reseller_clients WHERE partner_id = :partnerId AND phone IS NOT NULL AND (group_id IS NULL OR group_id = id)
    AND right(regexp_replace(phone, '\\D', '', 'g'), 8) = :last8 ORDER BY due_date NULLS LAST LIMIT 10`, { partnerId, last8: d.slice(-8) });
  return rows.filter((r) => samePhone(r.phone, phone));
}

async function clientById(partnerId, id) {
  const [c] = await q(`SELECT ${CLIENT_COLS} FROM reseller_clients WHERE partner_id = :partnerId AND id = :id`, { partnerId, id });
  return c || null;
}

/** Planos que o cliente pode escolher: preços da revenda; sem tabela, 1 mês pelo valor mensal da ficha. */
export function planOptions(settings, client) {
  const prices = settings.prices || {};
  const opts = PERIODS.filter((m) => Number(prices[m]) > 0).map((m) => ({ months: m, cents: Number(prices[m]) }));
  if (!opts.length && client?.priceCents > 0) opts.push({ months: 1, cents: client.priceCents });
  return opts;
}

/* ------------------------------------------------------------------ conversa */

const setFlow = (chatId, flow, data = null) => exec(`UPDATE whatsapp_chats SET flow = :flow, flow_data = CAST(:data AS jsonb), flow_at = now() WHERE id = :id`,
  { id: chatId, flow, data: data ? JSON.stringify(data) : null });
export const clearFlow = (chatId) => exec(`UPDATE whatsapp_chats SET flow = NULL, flow_data = NULL, flow_at = NULL WHERE id = :id`, { id: chatId });
export const flowActive = (chat) => !!chat?.flow && chat.flowAt && Date.now() - new Date(chat.flowAt).getTime() < FLOW_MINUTES * 60_000;

/** Passa a conversa para a revenda (mesmo comportamento do "falar com atendente"). */
async function handoff(bot, chat, jid, s, clientText, alertTitle, alertText) {
  await clearFlow(chat.id);
  await exec(`UPDATE whatsapp_chats SET paused_until = now() + (:h * interval '1 hour'), wants_attendant_at = now() WHERE id = :id`,
    { id: chat.id, h: Math.max(1, Math.min(72, Number(s.pauseHours) || 12)) });
  await say(bot, jid, clientText);
  await alertPartner(bot.partnerId, { kind: "whatsapp", severity: "important", title: alertTitle,
    message: `${chat.name || "Cliente"} (${formatPhone(chat.phone)}): ${alertText}`.slice(0, 600), link: "#/whatsapp",
    key: `wa-renew:${chat.id}:${new Date().toISOString().slice(0, 13)}` });
}

/** Painel da revenda vencido ou bloqueado: as TVs estão sem acesso, então não cobra (o cliente pagaria e continuaria sem sinal). */
async function refuseIfPanelOff(bot, chat, jid) {
  if (await panelWorking(bot.partnerId)) return false;
  await clearFlow(chat.id);
  await say(bot, jid, "A renovação não está disponível no momento, por isso não vou gerar nenhuma cobrança. 🙏\n\nPara falar com o atendente, digite *3*.");
  return true;
}

/** Cliente pediu para renovar ("5", "renovar", "pagar"…). */
export async function startRenew(bot, chat, jid, s) {
  if (await refuseIfPanelOff(bot, chat, jid)) return undefined;
  const rs = renewSettings(bot);
  if (!rs.enabled) return handoff(bot, chat, jid, s, "👍 Já chamei o atendente para fazer a sua renovação. Ele te responde por aqui em breve.",
    "Cliente quer renovar", "pediu para renovar a assinatura no WhatsApp.");
  const clients = chat.phone ? await clientsByPhone(bot.partnerId, chat.phone) : [];
  if (clients.length === 1) return showPlans(bot, chat, jid, s, clients[0]);
  if (clients.length > 1) {
    await setFlow(chat.id, "renew_pick", { ids: clients.map((c) => c.id) });
    const list = clients.map((c, i) => `${i + 1}️⃣ ${c.name || "TV"} — final ${c.mac.slice(-5)}${c.dueDate ? ` · vence ${brDate(c.dueDate)}` : ""}`).join("\n");
    return say(bot, jid, `Achei ${clients.length} assinaturas no seu número. Qual você quer renovar?\n\n${list}\n\nMande só o número. Para voltar, digite *menu*.`);
  }
  // Fez teste por este número: paga e continua com o mesmo usuário.
  const trial = await trialOfPhone(bot.partnerId, chat.phone || jid.slice(0, 30));
  if (trial?.waiting) return say(bot, jid, "Você tem um teste liberado, mas ele ainda não foi aberto na TV 📺\n\nAbra o app *DeltaTV*, escolha *Código de parceiro* e digite o código, o usuário e a senha que te mandei. Depois é só mandar *5* de novo para assinar com o mesmo acesso.\n\nPrefere ajuda? Digite *3*.");
  const tested = trial?.clientId && await clientById(bot.partnerId, trial.clientId);
  if (tested) return showPlans(bot, chat, jid, s, tested);
  await setFlow(chat.id, "renew_mac");
  return say(bot, jid, "Não encontrei sua assinatura por este número 🤔\n\nMe mande o *MAC* da sua TV (aparece na tela do app DeltaTV, ex.: AA:BB:CC:11:22:33).\n\nSe preferir falar com o atendente, digite *3*.");
}

async function showPlans(bot, chat, jid, s, client) {
  const opts = planOptions(renewSettings(bot), client);
  if (!opts.length) return handoff(bot, chat, jid, s, "👍 Já chamei o atendente para te passar o valor da renovação. Ele te responde por aqui.",
    "Cliente quer renovar", `quer renovar (${client.name || client.mac}), mas a tabela de preços da renovação está vazia.`);
  await setFlow(chat.id, "renew_plan", { clientId: client.id, options: opts });
  const today = new Date().toISOString().slice(0, 10);
  const due = client.isTrial ? "está em *teste grátis*" : client.dueDate ? (client.dueDate < today ? `venceu em *${brDate(client.dueDate)}*` : `vence em *${brDate(client.dueDate)}*`) : "sem vencimento cadastrado";
  const list = opts.map((o, i) => `${i + 1}️⃣ ${plural(o.months)} — *${money(o.cents)}*`).join("\n");
  let tpl = textOf(bot, "renewPlans");
  if (!tpl.includes("{planos}")) tpl += "\n\n{planos}"; // sem a lista o cliente não tem o que escolher
  return say(bot, jid, fillText(tpl, { assinatura: client.name || "Sua assinatura", tv: client.mac.slice(-5), situacao: due, planos: list }));
}

/** Resposta do cliente enquanto está no meio da renovação. Devolve true se tratou a mensagem. */
export async function onFlowMessage(bot, chat, jid, s, t, raw) {
  const data = chat.flowData || {};
  if (["renew_pick", "renew_mac", "renew_plan"].includes(chat.flow) && t !== "3" && await refuseIfPanelOff(bot, chat, jid)) return true; // venceu no meio da conversa
  if (chat.flow === "renew_pick") {
    const i = Number(t) - 1;
    const id = Number.isInteger(i) && data.ids?.[i];
    if (!id) { await say(bot, jid, "Não entendi 🙂 Mande só o número da assinatura da lista, ou *menu* para voltar."); return true; }
    const c = await clientById(bot.partnerId, id);
    if (!c) { await clearFlow(chat.id); await say(bot, jid, "Essa assinatura não está mais disponível. Digite *3* para falar com o atendente."); return true; }
    await showPlans(bot, chat, jid, s, c);
    return true;
  }
  if (chat.flow === "renew_mac") {
    if (t === "3") return false; // atendente: o menu principal trata
    const mac = normalizeMac(String(raw || "").trim());
    if (!mac) { await say(bot, jid, "Esse MAC não parece certo 🤔 Ele tem 12 letras/números, ex.: AA:BB:CC:11:22:33. Tente de novo ou digite *3* para o atendente."); return true; }
    const [c] = await q(`SELECT ${CLIENT_COLS} FROM reseller_clients WHERE partner_id = :partnerId AND upper(trim(mac)) = :mac`, { partnerId: bot.partnerId, mac });
    if (!c) {
      await handoff(bot, chat, jid, s, "Não achei essa TV nas assinaturas 😕 Já chamei o atendente, ele te responde por aqui.",
        "Cliente quer renovar", `quer renovar, mas o MAC ${mac} não está nos seus clientes.`);
      return true;
    }
    await showPlans(bot, chat, jid, s, c);
    return true;
  }
  if (chat.flow === "renew_plan") {
    const i = Number(t) - 1;
    const opt = Number.isInteger(i) ? data.options?.[i] : null;
    if (!opt) { await say(bot, jid, "Não entendi 🙂 Mande só o número do período, ou *menu* para voltar."); return true; }
    const c = await clientById(bot.partnerId, data.clientId);
    if (!c) { await clearFlow(chat.id); await say(bot, jid, "Essa assinatura não está mais disponível. Digite *3* para falar com o atendente."); return true; }
    await clearFlow(chat.id);
    if (c.isTrial) { // só cobra se o painel conseguir oficializar o teste: ninguém paga e fica sem sinal
      const ready = await trialReady(bot.partnerId, c.mac, opt.months);
      if (!ready.ok) {
        await handoff(bot, chat, jid, s, `Ótimo! 🎉 Já anotei: *${plural(opt.months)}* por *${money(opt.cents)}*. Chamei o atendente para liberar a sua assinatura, ele te responde por aqui.`,
          "Cliente em teste quer assinar", `quer assinar ${plural(opt.months)} (${money(opt.cents)})${ready.username ? `. Usuário do teste: ${ready.username}` : ""}. Não cobrei sozinho porque ${ready.reason}`);
        return true;
      }
    }
    await createPix(bot, chat, jid, s, c, opt);
    return true;
  }
  return false;
}

/* ------------------------------------------------------------------ Pix na conta da revenda */

export async function mpOf(botId) {
  const [r] = await q(`SELECT mp_token_enc AS enc FROM whatsapp_bots WHERE id = :botId`, { botId });
  if (!r?.enc) return null;
  try { return createMercadoPago({ accessToken: decryptSecret(r.enc), fetchImpl: mpFetch }); } catch { return null; }
}

/** InfinitePay da revenda (InfiniteTag + API Key opcional), quando é ela que recebe. */
export async function ipOf(botId) {
  const [r] = await q(`SELECT settings, ip_key_enc AS enc FROM whatsapp_bots WHERE id = :botId`, { botId });
  const rs = { ...RENEW_DEFAULTS, ...(r?.settings?.renew || {}) };
  if (rs.provider !== "infinitepay" || !ip.validHandle(rs.ipHandle)) return null;
  let apiKey = "";
  if (r.enc) { try { apiKey = decryptSecret(r.enc); } catch { /* chave trocada: segue sem API Key */ } }
  return { handle: ip.cleanHandle(rs.ipHandle), apiKey };
}

async function createPix(bot, chat, jid, s, client, opt) {
  if (renewSettings(bot).provider === "infinitepay") return createInfiniteLink(bot, chat, jid, s, client, opt);
  const mp = await mpOf(bot.id);
  const secret = crypto.randomBytes(24).toString("hex");
  const [row] = await q(`INSERT INTO whatsapp_renewals (partner_id, bot_id, chat_id, client_id, jid, phone, mac, client_name, months, amount_cents, status, webhook_secret)
    VALUES (:partnerId, :botId, :chatId, :clientId, :jid, :phone, :mac, :name, :months, :cents, :status, :secret) RETURNING id`,
  { partnerId: bot.partnerId, botId: bot.id, chatId: chat.id, clientId: client.id, jid, phone: chat.phone, mac: client.mac, name: client.name,
    months: opt.months, cents: opt.cents, status: mp ? "pending" : "manual", secret });
  if (!mp) {
    return handoff(bot, chat, jid, s, `Anotado: renovação de *${plural(opt.months)}* por *${money(opt.cents)}*. 👍 Já chamei o atendente para te passar o Pix.`,
      "Renovação pedida no WhatsApp", `quer renovar ${client.name || client.mac} por ${plural(opt.months)} (${money(opt.cents)}). Conecte o Mercado Pago em “Recebimentos” para o Pix sair sozinho.`);
  }
  const expiresAt = new Date(Date.now() + PIX_MINUTES * 60_000);
  let charge;
  try {
    charge = await mp.createCharge({
      id: row.id, amountCents: opt.cents, expiresAt,
      description: `Renovação ${plural(opt.months)} - ${bot.partnerName || "assinatura"}`.slice(0, 200),
      payer: { email: `cliente${digitsOf(chat.phone) || row.id.slice(0, 8)}@pagamentos.deltatv.com.br`, name: chat.name || client.name || "Cliente" },
      notificationUrl: `${evo.webhookBase()}/api/v1/whatsapp/pix/${row.id}/${secret}`,
    });
  } catch (e) {
    await exec(`UPDATE whatsapp_renewals SET status = 'failed', error = :e, updated_at = now() WHERE id = :id`, { id: row.id, e: e.message?.slice(0, 300) });
    return handoff(bot, chat, jid, s, "Não consegui gerar o Pix agora 😕 Já chamei o atendente para te ajudar com a renovação.",
      "Pix da renovação não saiu", `quer renovar ${plural(opt.months)} (${money(opt.cents)}), mas o Mercado Pago recusou: ${e.message}`);
  }
  await exec(`UPDATE whatsapp_renewals SET mp_payment_id = :ref, qr_code = :qr, expires_at = :exp, updated_at = now() WHERE id = :id`,
    { id: row.id, ref: charge.providerRef, qr: charge.qrCode, exp: charge.expiresAt || expiresAt });
  await say(bot, jid, fillText(textOf(bot, "renewPix"), { periodo: plural(opt.months), valor: money(opt.cents) }));
  await say(bot, jid, charge.qrCode);
}

/** InfinitePay: manda o link do checkout (Pix ou cartão). A confirmação vem pelo aviso da InfinitePay, conferido na API dela. */
async function createInfiniteLink(bot, chat, jid, s, client, opt) {
  const acc = await ipOf(bot.id);
  const secret = crypto.randomBytes(24).toString("hex");
  const [row] = await q(`INSERT INTO whatsapp_renewals (partner_id, bot_id, chat_id, client_id, jid, phone, mac, client_name, months, amount_cents, status, webhook_secret, provider)
    VALUES (:partnerId, :botId, :chatId, :clientId, :jid, :phone, :mac, :name, :months, :cents, :status, :secret, 'infinitepay') RETURNING id`,
  { partnerId: bot.partnerId, botId: bot.id, chatId: chat.id, clientId: client.id, jid, phone: chat.phone, mac: client.mac, name: client.name,
    months: opt.months, cents: opt.cents, status: acc ? "pending" : "manual", secret });
  if (!acc) {
    return handoff(bot, chat, jid, s, `Anotado: renovação de *${plural(opt.months)}* por *${money(opt.cents)}*. 👍 Já chamei o atendente para te passar o pagamento.`,
      "Renovação pedida no WhatsApp", `quer renovar ${client.name || client.mac} por ${plural(opt.months)} (${money(opt.cents)}). Informe a InfiniteTag em “Recebimentos” para o link sair sozinho.`);
  }
  let link;
  try {
    link = await ip.createLink({ handle: acc.handle, apiKey: acc.apiKey, orderNsu: row.id, cents: opt.cents,
      description: `Renovação ${plural(opt.months)} - ${bot.partnerName || "assinatura"}`,
      webhookUrl: `${evo.webhookBase()}/api/v1/whatsapp/pix/${row.id}/${secret}`,
      customer: { name: chat.name || client.name || "", phone: digitsOf(chat.phone) ? `55${digitsOf(chat.phone)}` : "" } });
  } catch (e) {
    await exec(`UPDATE whatsapp_renewals SET status = 'failed', error = :e, updated_at = now() WHERE id = :id`, { id: row.id, e: e.message?.slice(0, 300) });
    return handoff(bot, chat, jid, s, "Não consegui gerar o pagamento agora 😕 Já chamei o atendente para te ajudar com a renovação.",
      "Pagamento da renovação não saiu", `quer renovar ${plural(opt.months)} (${money(opt.cents)}), mas a InfinitePay recusou: ${e.message}`);
  }
  await exec(`UPDATE whatsapp_renewals SET pay_url = :url, ip_slug = COALESCE(:slug, ip_slug), expires_at = now() + interval '24 hours', updated_at = now() WHERE id = :id`,
    { id: row.id, url: link.url, slug: link.slug });
  await say(bot, jid, fillText(textOf(bot, "renewLink"), { periodo: plural(opt.months), valor: money(opt.cents) }));
  await say(bot, jid, link.url);
}

/* ------------------------------------------------------------------ pagamento confirmado */

async function renewalRow(id) {
  const [r] = await q(`SELECT r.*, b.instance_name AS "instanceName", b.settings AS "botSettings", (b.enabled AND b.status = 'connected') AS "botOn", p.name AS "partnerName" FROM whatsapp_renewals r
    LEFT JOIN whatsapp_bots b ON b.id = r.bot_id JOIN partners p ON p.id = r.partner_id WHERE r.id = :id`, { id });
  return r || null;
}

/** Confere no Mercado Pago (da revenda) e aplica a renovação se o Pix foi pago. Seguro para chamar várias vezes. */
export async function checkRenewal(id) {
  const r = await renewalRow(id);
  if (!r || r.status !== "pending" || !r.bot_id) return r?.status || null;
  if (r.provider === "infinitepay") {
    if (!r.ip_slug || !r.ip_transaction_nsu) return "pending"; // ainda não chegou o aviso de pagamento
    const acc = await ipOf(r.bot_id);
    if (!acc) return "pending";
    const p = await ip.checkPayment({ handle: acc.handle, apiKey: acc.apiKey, orderNsu: r.id, transactionNsu: r.ip_transaction_nsu, slug: r.ip_slug });
    return p.paid ? applyPaid(r) : "pending";
  }
  if (!r.mp_payment_id) return r.status;
  const mp = await mpOf(r.bot_id);
  if (!mp) return "pending";
  const p = await mp.getPayment(r.mp_payment_id);
  if (p.status === "paid" && p.amountCents >= r.amount_cents && String(p.externalReference) === String(r.id)) return applyPaid(r);
  if (p.status === "cancelled" || (p.status === "pending" && r.expires_at && Date.now() > new Date(r.expires_at).getTime() + 10 * 60_000)) {
    await exec(`UPDATE whatsapp_renewals SET status = 'expired', updated_at = now() WHERE id = :id AND status = 'pending'`, { id });
    return "expired";
  }
  return "pending";
}

/**
 * Renova a linha no painel IPTV (renovação configurada no DNS) e grava o resultado na renovação.
 * Cliente com vários aparelhos: renova a linha de cada aparelho, uma vez por usuário IPTV (aparelhos com o mesmo
 * usuário renovam juntos).
 */
async function renewPanelLine(r, until, only = null, retry = false) {
  let line = { status: "manual", reason: "Cliente sem TV ligada." };
  let username = ""; let rest = null;
  if (until && r.mac) {
    const macs = r.client_id ? (await q(`SELECT DISTINCT upper(trim(m.mac)) AS mac FROM reseller_clients c
        JOIN reseller_clients m ON m.partner_id = c.partner_id AND (m.id = c.id OR (c.group_id IS NOT NULL AND m.group_id = c.group_id))
       WHERE c.id = :id AND c.partner_id = :partnerId`, { id: r.client_id, partnerId: r.partner_id })).map((x) => x.mac) : [];
    if (!macs.length) macs.push(String(r.mac).trim().toUpperCase());
    const acts = await q(`SELECT DISTINCT ON (upper(trim(mac))) upper(trim(mac)) AS mac, provider_id AS "providerId", credentials_enc AS enc
        FROM activations WHERE partner_id = :partnerId AND upper(trim(mac)) IN (:macs) AND status <> 'revoked' AND credentials_enc IS NOT NULL
       ORDER BY upper(trim(mac)), activated_at DESC`, { partnerId: r.partner_id, macs });
    const lines = new Map(); // provedor + usuário -> dados (mesmo usuário em 2 TVs = 1 renovação)
    for (const a of acts) {
      let creds = {};
      try { creds = JSON.parse(decryptSecret(a.enc)); } catch { /* */ }
      if (!creds.username || (only && !only.has(creds.username))) continue;
      const key = `${a.providerId}|${creds.username}`;
      if (!lines.has(key)) lines.set(key, { providerId: a.providerId, username: creds.username, password: creds.password || "", mac: a.mac });
    }
    if (!lines.size) line = { status: "manual", reason: "A TV deste cliente não tem usuário e senha de lista salvos." };
    else {
      const results = [];
      for (const l of lines.values()) {
        let res = await renewLine(r.partner_id, l.providerId, { username: l.username, password: l.password, months: r.months, until, mac: l.mac, phone: r.phone || "", name: r.client_name || "", retry, renewalId: r.id })
          .catch((e) => ({ status: "failed", reason: e.message }));
        // A linha foi apagada do painel: cria outra e põe na TV.
        if (res.gone) res = await recreateLine(r.partner_id, l.providerId, { username: l.username, password: l.password, months: r.months, until, phone: r.phone || "", name: r.client_name || "", was: res.was, allowed: !(retry && MAYBE_MADE.test(r.line_error || "")) });
        results.push({ ...res, username: l.username });
      }
      const bad = results.filter((x) => !["renewed", "queued"].includes(x.status)); const queued = results.filter((x) => x.status === "queued");
      if (queued.length) rest = { total: results.length, renewed: results.length - bad.length - queued.length, bad: bad.map((x) => `${x.username}: ${x.reason || x.status}`) };
      username = (bad.length ? bad : results).map((x) => x.username).join(", ");
      const made = results.filter((x) => x.created && x.status === "renewed");
      line = queued.length ? { status: "queued", reason: [...queued, ...bad].map((x) => `${x.username}: ${x.reason || x.status}`).join("; ") }
        : !bad.length ? { status: "renewed", created: made.map((x) => `${x.username} → ${x.created}`).join(", "), warning: made.map((x) => x.warning).filter(Boolean).join(" ") }
        : { status: bad.some((x) => x.status === "failed") ? "failed" : "manual", gone: bad.some((x) => x.gone),
          reason: (results.length > 1 ? `${results.length - bad.length} de ${results.length} linhas renovadas. ` : "") + bad.map((x) => `${x.username}: ${x.reason || x.status}`).join("; ") };
    }
  }
  await exec(`UPDATE whatsapp_renewals SET line_status = :s, line_error = :e, line_rest = CAST(:rest AS jsonb), updated_at = now() WHERE id = :id`,
    { id: r.id, s: line.status, rest: rest && JSON.stringify(rest), e: line.status === "renewed" ? null : (line.reason || "").slice(0, 300) });
  return { line, username };
}

/** Tenta de novo renovar a linha de um pagamento já recebido (ex.: depois de configurar o link de renovação). Não cobra nem muda o vencimento. */
export async function retryPanelLine(id) {
  const r = await renewalRow(id);
  if (!r) throw new AppError(404, "NOT_FOUND", "Renovação não encontrada.");
  if (r.status !== "paid") throw new AppError(409, "RENEW_NOT_PAID", "Esta renovação ainda não foi paga.");
  if (r.line_status === "renewed") return { status: "renewed", already: true };
  const until = dayOf(r.renewed_until);
  // Várias linhas: tenta só as que falharam (o link pode somar meses; repetir uma já renovada daria meses a mais).
  const failed = String(r.line_error || "").replace(/^\d+ de \d+ linhas renovadas\. /, "").split("; ").map((x) => x.split(": ")[0]).filter(Boolean);
  const multi = /^\d+ de \d+ linhas renovadas\. /.test(String(r.line_error || ""));
  const { line } = await renewPanelLine(r, until, multi && failed.length ? new Set(failed) : null, true);
  if (line.status === "queued") await finishQueued(id);
  return line;
}

/** O Sigma (fila de pagos) terminou as linhas deste pagamento: junta com as outras linhas, grava e avisa. Chamar de novo não avisa duas vezes. */
export async function finishQueued(id) {
  const r = await renewalRow(id);
  if (!r?.line_rest || !["queued", "manual", "failed"].includes(r.line_status)) return;
  const lines = await linesOf(id);
  if (!lines.length || lines.some((x) => ["fila", "enviado", "executando"].includes(x.status))) return;
  const { total, renewed, bad: others } = r.line_rest; const wrong = lines.filter((x) => x.status !== "renovado");
  const bad = [...others, ...wrong.map((x) => `${x.username}: ${x.reason || "não renovou"}`)];
  const line = !bad.length ? { status: "renewed" } : { status: !others.length && wrong.every((x) => x.status === "falhou") ? "failed" : "manual", reason: (total > 1 ? `${total - bad.length} de ${total} linhas renovadas. ` : "") + bad.join("; ") };
  const e = line.reason ? line.reason.slice(0, 300) : null;
  const [won] = await q(`UPDATE whatsapp_renewals SET line_status = :s, line_error = :e, updated_at = now() WHERE id = :id AND line_status = :from AND (line_status, COALESCE(line_error, '')) IS DISTINCT FROM (:s, COALESCE(:e, '')) RETURNING id`, { id, s: line.status, e, from: r.line_status });
  if (won) await tellPaid(r, { until: dayOf(r.renewed_until), converted: false, line, username: (wrong.length ? wrong : lines).map((x) => x.username).join(", "), step: `:${line.status}:${Date.now()}` });
}

/** Conta o resultado para o cliente e para a revenda. Linha que não renovou sozinha: o cliente sabe que o atendente vai finalizar. */
async function tellPaid(r, { until, converted, line, username, step = "" }) {
  const ok = line.status === "renewed"; const queued = line.status === "queued";
  // Pagou na TV: ela mostra o resultado; o WhatsApp só entra quando falta o atendente.
  const jid = r.jid || (!ok && !queued && r.botOn ? jidOf(r.phone) : null);
  if (r.instanceName && jid) {
    await say({ instanceName: r.instanceName }, jid, ok && until
      ? fillText(textOf({ settings: r.botSettings }, "renewPaid"), { periodo: plural(r.months), vencimento: brDate(until), valor: money(r.amount_cents) })
      : queued ? "✅ *Pagamento recebido!* Obrigado! 😊\n\nEstou renovando o seu acesso e te aviso aqui quando terminar."
      : `✅ *Pagamento recebido!* Obrigado! 😊\n\n👨‍💻 Já chamei o atendente para finalizar a liberação do seu acesso. Ele fala com você por aqui em breve.`);
    if (!ok && !queued) await exec(`UPDATE whatsapp_chats SET wants_attendant_at = now(), paused_until = now() + (:h * interval '1 hour') WHERE bot_id = :bot AND (id = :chat OR jid = :jid)`,
      { bot: r.bot_id, chat: r.chat_id || null, jid, h: Math.max(1, Math.min(72, Number(r.botSettings?.pauseHours) || 12)) });
  }
  const lineText = line.created ? `A linha antiga não existia mais no painel IPTV: criei uma nova e ela já está na TV (${line.created}).${line.warning ? ` ${line.warning}` : ""}`
    : ok ? "A linha no painel IPTV foi renovada automaticamente." : queued ? line.reason
      : line.gone ? `Ele está sem lista e já foi avisado de que você vai finalizar. ${line.reason}`
        : `Renove a linha${username ? ` ${username}` : ""} por ${plural(r.months)} no painel IPTV${line.reason ? ` (${line.reason})` : ""}.`;
  await alertPartner(r.partner_id, { kind: "whatsapp", severity: ok || queued ? "info" : "important",
    title: queued ? "Renovação paga: na fila do Sigma" : ok ? (converted ? "Teste virou cliente pagante!" : line.created ? "Renovação paga: lista nova criada" : "Renovação paga pelo WhatsApp")
      : line.gone ? "Cliente pagou e está sem lista" : converted ? "Teste pago — oficialize no painel" : "Renovação paga — renove a linha no painel",
    message: `${r.client_name || "Cliente"} (${formatPhone(r.phone)}) pagou ${money(r.amount_cents)} por ${plural(r.months)}${until ? `; vencimento novo ${brDate(until)}` : ""}. ${lineText}`.slice(0, 900),
    link: "#/whatsapp", key: `wa-renew-paid:${r.id}${step}` });
}

/** O servidor parou no meio de um pagamento: não repete nada no painel (pode já ter renovado), chama a revenda. */
async function finishStuck() {
  const rows = await q(`UPDATE whatsapp_renewals SET line_status = 'manual', line_error = :e, updated_at = now() WHERE status = 'paid' AND line_status IS NULL
      AND paid_at < now() - interval '10 minutes' AND paid_at > now() - interval '1 day' RETURNING id`, { e: STUCK });
  for (const { id } of rows) {
    const r = await renewalRow(id);
    await tellPaid(r, { until: dayOf(r.renewed_until), converted: false, line: { status: "manual", reason: STUCK }, username: "" }).catch((e) => console.warn("[whatsapp] pagamento parado:", e.message));
  }
}
const STUCK = "A lista nova já pode ter sido criada ou renovada: o servidor reiniciou no meio. Confira no painel.";

async function applyPaid(r) {
  // Só uma vez: quem conseguir trocar pending -> paid aplica a renovação.
  const won = await q(`UPDATE whatsapp_renewals SET status = 'paid', paid_at = now(), updated_at = now() WHERE id = :id AND status = 'pending' RETURNING id`, { id: r.id });
  if (!won.length) return "paid";
  let until = null; let converted = false;
  if (r.client_id) {
    const [c] = await q(`UPDATE reseller_clients SET
        due_date = CASE WHEN due_date IS NULL AND CAST(:planned AS date) IS NOT NULL THEN CAST(:planned AS date) ELSE (GREATEST(COALESCE(due_date, (now() AT TIME ZONE :tz)::date), (now() AT TIME ZONE :tz)::date) + (:months * interval '1 month'))::date END,
        is_trial = false, trial_converted_at = CASE WHEN is_trial THEN now() ELSE trial_converted_at END, updated_at = now()
      WHERE id = :id AND partner_id = :partnerId RETURNING trim(mac) AS mac, to_char(due_date, 'YYYY-MM-DD') AS due, COALESCE(trial_converted_at = now(), false) AS converted`,
    // Cobrança feita sem vencimento no cadastro: a data combinada ao cobrar já veio gravada em renewed_until.
    { id: r.client_id, partnerId: r.partner_id, months: r.months, tz: TZ, planned: r.renewed_until ?? null });
    if (c) { until = c.due; converted = c.converted; broadcastExpiryForClient(r.partner_id, c.mac); }
  }
  await exec(`UPDATE whatsapp_renewals SET renewed_until = :until, updated_at = now() WHERE id = :id`, { id: r.id, until });
  await audit({ actor: null, action: "whatsapp.renewal.paid", entityType: "reseller_client", entityId: r.client_id,
    metadata: { renewalId: r.id, months: r.months, amountCents: r.amount_cents, until } });

  // Linha no painel IPTV.
  const { line, username } = await renewPanelLine(r, until);

  await tellPaid(r, { until, converted, line, username });
  if (line.status === "queued") await finishQueued(r.id); // o PC pode ter terminado enquanto avisávamos
  return "paid";
}

/** Aviso do Mercado Pago (o segredo na URL identifica a renovação; o status sempre é conferido na API). */
export async function onPixWebhook(id, secret, body = {}) {
  const [r] = await q(`SELECT webhook_secret AS s, provider FROM whatsapp_renewals WHERE id = :id`, { id }).catch(() => []);
  if (!r || !secret || r.s.length !== secret.length || !crypto.timingSafeEqual(Buffer.from(r.s), Buffer.from(secret))) return false;
  // InfinitePay: o aviso traz slug e transaction_nsu; só servem para perguntar à InfinitePay se foi pago (o aviso em si não vale como prova).
  if (r.provider === "infinitepay") {
    const slug = String(body?.invoice_slug || body?.slug || "").slice(0, 120);
    const nsu = String(body?.transaction_nsu || "").slice(0, 120);
    if (!slug || !nsu || (body?.order_nsu && String(body.order_nsu) !== id)) return true;
    await exec(`UPDATE whatsapp_renewals SET ip_slug = :slug, ip_transaction_nsu = :nsu, updated_at = now() WHERE id = :id AND status = 'pending'`, { id, slug, nsu });
  }
  await checkRenewal(id).catch((e) => console.warn("[whatsapp] renovação:", e.message));
  return true;
}

/** A cada minuto: confere os Pix pendentes (caso o aviso do Mercado Pago não chegue). */
export async function pollPending() {
  // Mercado Pago: dá para perguntar pelo id do pagamento. InfinitePay: só depois que o aviso trouxe slug e transaction_nsu.
  const rows = await q(`SELECT id FROM whatsapp_renewals WHERE status = 'pending' AND (
      (provider = 'mercadopago' AND mp_payment_id IS NOT NULL AND created_at > now() - interval '3 hours')
      OR (provider = 'infinitepay' AND ip_transaction_nsu IS NOT NULL AND created_at > now() - interval '25 hours'))
    ORDER BY created_at LIMIT 60`);
  for (const r of rows) await checkRenewal(r.id).catch((e) => console.warn("[whatsapp] renovação pendente:", e.message));
  await finishStuck().catch((e) => console.warn("[whatsapp] pagamento parado:", e.message));
  await exec(`UPDATE whatsapp_renewals SET status = 'expired', updated_at = now() WHERE status = 'pending'
    AND created_at <= now() - CASE WHEN provider = 'infinitepay' THEN interval '25 hours' ELSE interval '3 hours' END`);
}

/* ------------------------------------------------------------------ lembrete de vencimento */

let reminding = false;
/**
 * Só das 9h às 20h; 1 lembrete por vencimento; poucos por rodada e com pausa entre eles (protege o número).
 * Painel da revenda desativado ou bloqueado: não envia (as TVs estão sem acesso). Renovou, volta sozinho.
 */
export async function sendReminders({ perRun = 20, gapMs = 9000, anyHour = false } = {}) {
  if (reminding) return 0;
  const hour = Number(new Date().toLocaleString("en-US", { timeZone: TZ, hour: "2-digit", hour12: false }));
  if (!anyHour && (hour < 9 || hour >= 20)) return 0;
  reminding = true;
  let sent = 0;
  try {
    const bots = await q(`SELECT b.id, b.partner_id AS "partnerId", b.instance_name AS "instanceName", b.settings, p.name AS "partnerName"
      FROM whatsapp_bots b JOIN partners p ON p.id = b.partner_id
      WHERE b.enabled AND b.status = 'connected' AND (b.settings -> 'renew' ->> 'enabled') = 'true' AND (b.settings -> 'renew' ->> 'reminder') = 'true'`);
    for (const bot of bots) {
      const rs = renewSettings(bot);
      const days = Math.max(1, Math.min(10, Number(rs.reminderDays) || 2));
      const due = await q(`SELECT id, name, phone, to_char(due_date, 'YYYY-MM-DD') AS "dueDate" FROM reseller_clients
        WHERE partner_id = :partnerId AND NOT is_trial AND phone IS NOT NULL AND (group_id IS NULL OR group_id = id) AND due_date = (now() AT TIME ZONE :tz)::date + :days
          AND renew_reminded_for IS DISTINCT FROM due_date
          AND EXISTS (SELECT 1 FROM partners p WHERE p.id = reseller_clients.partner_id AND ${STATE_SQL} NOT IN ('disabled', 'blocked'))
        ORDER BY id LIMIT :limit`, { partnerId: bot.partnerId, tz: TZ, days, limit: perRun });
      for (const c of due) {
        const jid = jidOf(c.phone);
        // Marca antes de enviar: se o envio falhar, não insiste (nada de mensagens repetidas).
        await exec(`UPDATE reseller_clients SET renew_reminded_for = due_date WHERE id = :id`, { id: c.id });
        if (!jid) continue;
        const first = String(c.name || "").trim().split(/\s+/)[0];
        await say(bot, jid, fillText(textOf(bot, "renewReminder"), { nome: first ? `, ${first}` : "", revenda: bot.partnerName, vencimento: brDate(c.dueDate) }));
        sent += 1;
        if (gapMs) await new Promise((res) => setTimeout(res, gapMs + Math.floor(Math.random() * gapMs)));
      }
    }
  } finally { reminding = false; }
  return sent;
}

/* ------------------------------------------------------------------ painel */

export async function renewOverview(partnerId, bot) {
  const [rows, stats] = await Promise.all([
    q(`SELECT id, client_name AS "clientName", phone, mac, months, amount_cents AS "amountCents", status, provider, line_status AS "lineStatus",
         line_error AS "lineError", CASE WHEN status = 'paid' THEN to_char(renewed_until, 'YYYY-MM-DD') END AS "renewedUntil", paid_at AS "paidAt", created_at AS "createdAt"
       FROM whatsapp_renewals WHERE partner_id = :partnerId ORDER BY created_at DESC LIMIT 30`, { partnerId }),
    q(`SELECT count(*) FILTER (WHERE status = 'paid')::int AS paid, COALESCE(sum(amount_cents) FILTER (WHERE status = 'paid'), 0)::bigint AS cents,
         count(*) FILTER (WHERE status = 'paid' AND line_status NOT IN ('renewed', 'queued'))::int AS "lineTodo"
       FROM whatsapp_renewals WHERE partner_id = :partnerId AND created_at >= date_trunc('month', now() AT TIME ZONE :tz) AT TIME ZONE :tz`, { partnerId, tz: TZ }),
  ]);
  const [tok] = bot ? await q(`SELECT mp_token_enc IS NOT NULL AS has, ip_key_enc IS NOT NULL AS "hasIp" FROM whatsapp_bots WHERE id = :id`, { id: bot.id }) : [];
  return { settings: renewSettings(bot), hasMpToken: !!tok?.has, hasIpKey: !!tok?.hasIp, renewals: rows,
    month: { paid: Number(stats[0]?.paid || 0), cents: Number(stats[0]?.cents || 0), lineTodo: Number(stats[0]?.lineTodo || 0) } };
}

async function checkMpToken(token) {
  let res;
  try { res = await mpFetch("https://api.mercadopago.com/users/me", { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) }); }
  catch { throw new AppError(502, "MP_UNREACHABLE", "Não consegui falar com o Mercado Pago agora. Tente de novo em instantes."); }
  if (!res.ok) throw new AppError(422, "MP_TOKEN_INVALID", "O Mercado Pago não aceitou esse Access Token. Use o Access Token de Produção (Mercado Pago → Suas integrações → Credenciais).");
  const me = await res.json().catch(() => ({}));
  return { account: me.nickname || me.email || null };
}

export async function saveRenewSettings(partnerId, botId, input, actor) {
  const [b] = await q(`SELECT settings FROM whatsapp_bots WHERE id = :botId AND partner_id = :partnerId`, { botId, partnerId });
  if (!b) throw new AppError(404, "NOT_FOUND", "Conecte o WhatsApp primeiro.");
  if (input.mpToken && !/^(APP_USR|TEST)-[A-Za-z0-9-]+$/.test(input.mpToken)) throw new AppError(422, "MP_TOKEN_INVALID", "Access Token inválido: o de produção começa com APP_USR-.");
  if (input.ipKey && !/^inchk_[A-Za-z0-9_-]+$/.test(input.ipKey)) throw new AppError(422, "INFINITEPAY_KEY_INVALID", "API Key inválida: a do Checkout InfinitePay começa com inchk_.");
  const cur = { ...RENEW_DEFAULTS, ...(b.settings?.renew || {}) };
  const next = { ...cur };
  if (input.enabled !== undefined) next.enabled = !!input.enabled;
  if (input.reminder !== undefined) next.reminder = !!input.reminder;
  if (input.reminderDays !== undefined) next.reminderDays = input.reminderDays;
  if (input.provider !== undefined) next.provider = input.provider;
  if (input.ipHandle !== undefined) {
    if (input.ipHandle && !ip.validHandle(input.ipHandle)) throw new AppError(422, "INFINITEPAY_HANDLE_INVALID", "InfiniteTag inválida: use o seu nome de usuário do app InfinitePay, sem o $.");
    next.ipHandle = ip.cleanHandle(input.ipHandle);
  }
  if (next.enabled && next.provider === "infinitepay" && !next.ipHandle) throw new AppError(422, "INFINITEPAY_HANDLE_REQUIRED", "Informe a sua InfiniteTag para receber pela InfinitePay.");
  if (input.prices !== undefined) {
    next.prices = {};
    for (const m of PERIODS) { const v = Number(input.prices?.[m]); if (v > 0) next.prices[m] = Math.round(v); }
  }
  let account = null;
  if (input.mpToken !== undefined) {
    if (input.mpToken) {
      ({ account } = await checkMpToken(input.mpToken));
      await exec(`UPDATE whatsapp_bots SET mp_token_enc = :enc WHERE id = :id`, { id: botId, enc: encryptSecret(input.mpToken) });
    } else await exec(`UPDATE whatsapp_bots SET mp_token_enc = NULL WHERE id = :id`, { id: botId });
  }
  if (input.ipKey !== undefined) await exec(`UPDATE whatsapp_bots SET ip_key_enc = :enc WHERE id = :id`, { id: botId, enc: input.ipKey ? encryptSecret(input.ipKey) : null });
  await exec(`UPDATE whatsapp_bots SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{renew}', CAST(:r AS jsonb)), updated_at = now() WHERE id = :id`,
    { id: botId, r: JSON.stringify(next) });
  await audit({ actor, action: "whatsapp.renew.settings", entityType: "whatsapp_bot", entityId: botId,
    metadata: { enabled: next.enabled, reminder: next.reminder, periods: Object.keys(next.prices), mpToken: input.mpToken === undefined ? "kept" : input.mpToken ? "set" : "removed",
      provider: next.provider, ipKey: input.ipKey === undefined ? "kept" : input.ipKey ? "set" : "removed" } });
  return { account };
}

/** Botão "Tentar de novo" (só renovações pagas da própria revenda). Antes de chamar o painel, confere se já renovou. */
export async function retryLineFor(partnerId, id, actor) {
  const [own] = await q(`SELECT id FROM whatsapp_renewals WHERE id = :id AND partner_id = :partnerId AND status = 'paid'`, { id, partnerId });
  if (!own) throw new AppError(404, "NOT_FOUND", "Renovação não encontrada.");
  const line = await retryPanelLine(id);
  await audit({ actor, action: "whatsapp.renewal.line_retry", entityType: "whatsapp_renewal", entityId: id, metadata: { status: line.status } });
  return { status: line.status, message: line.status === "renewed" ? "Linha renovada no painel IPTV." : line.reason || "Não foi possível renovar." };
}

/** Revenda renovou a linha à mão no painel IPTV. */
export async function markLineDone(partnerId, id, actor) {
  const rows = await q(`UPDATE whatsapp_renewals SET line_status = 'renewed', line_error = NULL, updated_at = now()
    WHERE id = :id AND partner_id = :partnerId AND status = 'paid' RETURNING id`, { id, partnerId });
  if (!rows.length) throw new AppError(404, "NOT_FOUND", "Renovação paga não encontrada.");
  await cancelQueued(id); // já foi feita à mão: o Sigma não renova outra vez
  await audit({ actor, action: "whatsapp.renewal.line_done", entityType: "whatsapp_renewal", entityId: id });
  return { ok: true };
}
