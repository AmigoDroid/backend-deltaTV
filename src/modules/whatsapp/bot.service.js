/*
 * Chatbot de WhatsApp do Revenda Pro.
 *
 * Cada conta conecta o PRÓPRIO número (QR code, Evolution API). O bot responde com um menu:
 *   1 Teste grátis   → gera o teste no painel IPTV (gerador da conta) e manda código de parceiro + usuário + senha
 *   2 Como instalar  → texto da revenda (ou o padrão com a Loja DeltaTV)
 *   3 Atendente      → pausa o bot naquela conversa e avisa a revenda no sino
 * Quando a própria revenda responde pelo celular, o bot fica quieto naquela conversa por algumas horas.
 *
 *   5 Renovar       → Pix na conta Mercado Pago da revenda e renovação automática (ver renew.service.js)
 * Proteção do número: o bot só RESPONDE (a única exceção é o lembrete de vencimento, que a revenda liga se quiser), ignora grupos/status, não repete o menu
 * em sequência e respeita os mesmos limites de teste do gerador (por dia e por telefone).
 */
import crypto from "node:crypto";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { alertPartner } from "../notifications/alerts.service.js";
import * as evo from "./evolution.client.js";
import { say, wasSentByBot, formatPhone } from "./send.js";
import { stepsFor, SYSTEMS, systemOf, systemsText } from "./tv-guide.js";
import { createTvLink, tvLinkFor } from "./tv-link.service.js";
import * as renew from "./renew.service.js";
import { appRenewStatusFor } from "./app-renew.service.js";
import { contactPhotos, forgetPhotos, photoStats, stopPhotos } from "./photos.service.js";
import { callPanel, loadGenerator, logRun, note, noIp, trialEnd } from "../revenda-pro/trial-generator.service.js";

const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const exec = (sql, replacements = {}) => sequelize.query(sql, { replacements });

export const DEFAULTS = {
  welcome: "Olá{nome}! 👋 Aqui é o atendimento automático da *{revenda}*.",
  menu: "Escolha uma opção e mande só o número:\n\n1️⃣ Teste grátis\n2️⃣ Ativar canais na TV\n3️⃣ Falar com atendente\n4️⃣ Encerrar atendimento",
  install: "📺 *Vamos pôr os canais na sua TV!*\nEu te ajudo passo a passo.",
  trial: "✅ *Seu teste grátis está pronto!* ({horas} h)\n⏰ Vale até {fim}.\n\n📺 Digite *2* que eu te ensino a pôr na sua TV, *sem digitar usuário nem senha*.\n\nSe preferir digitar na TV, abra o *DeltaTV*, escolha *Código de parceiro* e use:\n🔑 *Código:* {codigo}\n👤 *Usuário:* {usuario}\n🔒 *Senha:* {senha}",
  trialFail: "Só um instante! 🙂 Já chamei o atendente para liberar o seu teste, ele te responde por aqui.",
  attendant: "👍 Já chamei o atendente. Ele vai te responder por aqui em breve.\n\nSe quiser voltar ao menu, digite *menu*.",
  close: "✅ Atendimento encerrado. Obrigado pelo contato! 😊\n\nQuando precisar de novo, é só mandar *menu*.",
  thanks: "Por nada! 😊 Quando precisar, é só mandar *menu*.",
  pauseHours: 12,
  closedHours: 24,
  trialProviderId: null,
  photos: true, // mostrar a foto de perfil dos clientes no painel (photos.service.js)
  ...renew.RENEW_TEXTS,
};
const MENU_COOLDOWN_MS = 10 * 60_000; // mensagem que o bot não entende: no máximo 1 menu a cada 10 min
const THANKS = /^(muito )?(obrigad[oa]|obg|brigad[oa]|vlw|valeu|ok|okay|blz|beleza|show|top|certo|ta bom|ta otimo|perfeito|massa|joia|tmj|👍|🙏|❤️|😊)[\s!.👍🙏😊❤️]*$/;
// Descanso (depois de "ok"/"obrigado" ou de encerrar): o bot não puxa assunto, mas atende quem escolhe uma opção ou volta a cumprimentar.
const GREETING = /^(oi+e?|ola|opa|bom dia|boa tarde)\b/;
const JUST_THANKS = /^(muito )?(obrigad|obg|brigad|valeu|vlw|agradec)/;
const resting = (chat) => chat.flow === "rest" && new Date(chat.flowData?.until || 0) > new Date();
/** Tira a pausa e entra em descanso por `h` horas. */
const rest = (id, h) => exec(`UPDATE whatsapp_chats SET paused_until = NULL, wants_attendant_at = NULL, flow = 'rest', flow_data = CAST(:data AS jsonb), flow_at = now() WHERE id = :id`,
  { id, data: JSON.stringify({ until: new Date(Date.now() + h * 3600e3) }) });
const CLOSE = /^(4|encerrar|encerra|finalizar|finaliza|sair|tchau|fim|parar)\b/;
const fill = (t, vars) => String(t).replace(/\{(\w+)\}/g, (m, k) => (vars[k] ?? m));
const norm = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
const settingsOf = (bot) => ({ ...DEFAULTS, ...(bot?.settings || {}) });

/* ------------------------------------------------------------------ painel */

async function botOf(partnerId) {
  const [b] = await q(`SELECT id, partner_id AS "partnerId", instance_name AS "instanceName", webhook_secret AS "secret", status, phone,
    profile_name AS "profileName", enabled, settings, last_event_at AS "lastEventAt" FROM whatsapp_bots WHERE partner_id = :partnerId`, { partnerId });
  return b || null;
}

/**
 * Confere o estado REAL do número na Evolution e corrige o banco (o aviso de conexão pode se perder, ex.: Evolution
 * reiniciada). Com o número conectado, reaponta o webhook para o DeltaTV — se ele tiver se perdido, as mensagens voltam a chegar.
 */
export async function syncBot(bot, { checkSocket = false } = {}) {
  if (!bot || !evo.evolutionConfigured()) return bot?.status || null;
  const read = () => evo.connectionState(bot.instanceName).catch(() => null);
  let state = await read();
  if (!state) return bot.status; // Evolution fora do ar: não mexe
  // Vigia: "open" mas a conexão morta = número que não recebe nada. Reinicia só ele.
  if (state === "open" && checkSocket && !(await evo.socketAlive(bot.instanceName, bot.phone)) && mayHeal(bot.id)) {
    console.warn(`[whatsapp] conexão travada em ${bot.instanceName}: reiniciando a instância`);
    await evo.restartInstance(bot.instanceName).catch((e) => console.warn("[whatsapp] reinício falhou:", e.message));
    state = (await read()) || state;
  }
  // A Evolution desistiu de reconectar (ex.: a rede caiu bem na hora), mas a sessão salva continua valendo: conecta de novo, sem QR.
  // Quando o celular desconectou o aparelho, ela mesma grava "close": aí só lendo o QR.
  if (state === "close" && (await evo.fetchInstance(bot.instanceName))?.savedState === "open" && mayHeal(bot.id)) {
    console.warn(`[whatsapp] ${bot.instanceName} parou de reconectar: conectando de novo com a sessão salva`);
    await evo.connect(bot.instanceName).catch((e) => console.warn("[whatsapp] reconexão falhou:", e.message));
    state = (await read()) || state;
  }
  const status = state === "open" ? "connected" : state === "connecting" ? "connecting" : "disconnected";
  if (status === "connected") await evo.setWebhook(bot.instanceName, `${evo.webhookBase()}/api/v1/whatsapp/webhook/${bot.id}/${bot.secret}`).catch(() => {});
  if (status !== bot.status) await exec(`UPDATE whatsapp_bots SET status = :status, updated_at = now() WHERE id = :id`, { id: bot.id, status });
  if (status === "disconnected" && bot.status === "connected" && bot.partnerId) void alertDown(bot);
  return status;
}
const healed = new Map(); // no máximo um conserto por número a cada 10 min: reiniciar sem parar também derruba o atendimento
function mayHeal(id) { if (Date.now() - (healed.get(id) || 0) < 10 * 60_000) return false; healed.set(id, Date.now()); return true; }
const alertDown = (bot) => alertPartner(bot.partnerId, { kind: "whatsapp", severity: "warning", title: "WhatsApp desconectado", key: `wa-down:${bot.id}:${new Date().toISOString().slice(0, 13)}`,
  message: "O WhatsApp do atendimento automático desconectou. Abra “WhatsApp” no painel e leia o QR code de novo.", link: "#/whatsapp" });

/** A cada 5 min (scheduler): sincroniza todos os números com a Evolution. */
let versionChecked = false;
export async function syncAllBots() {
  const bots = await q(`SELECT id, partner_id AS "partnerId", instance_name AS "instanceName", webhook_secret AS "secret", status, phone FROM whatsapp_bots WHERE enabled`);
  if (bots.length && !versionChecked) {
    const v = await evo.version(); versionChecked = !!v;
    if (evo.goesDeaf(v)) console.warn(`[whatsapp] Evolution API ${v}: nesta versão o número para de receber mensagens mesmo "conectado". Atualize para a 2.3.8 (deploy/evolution/LEIA-ME.md).`);
  }
  for (const b of bots) await syncBot(b, { checkSocket: true }).catch((e) => console.warn("[whatsapp] sync:", e.message));
}

export async function overview(partnerId) {
  const bot = await botOf(partnerId);
  if (bot) bot.status = await syncBot(bot);
  const [gens, tests, waiting] = await Promise.all([
    q(`SELECT g.provider_id AS "providerId", p.name, g.hours, g.enabled FROM trial_generators g JOIN partner_providers p ON p.id = g.provider_id
       WHERE g.partner_id = :partnerId AND p.deleted_at IS NULL ORDER BY p.name`, { partnerId }),
    q(`SELECT phone, client_name AS "name", username, status, error, created_at AS "createdAt" FROM trial_generations WHERE partner_id = :partnerId AND source = 'whatsapp'
       ORDER BY created_at DESC LIMIT 20`, { partnerId }),
    bot ? q(`SELECT id, phone, name, wants_attendant_at AS "wantsAt", paused_until AS "pausedUntil" FROM whatsapp_chats
       WHERE bot_id = :botId AND wants_attendant_at IS NOT NULL AND paused_until > now() ORDER BY wants_attendant_at DESC LIMIT 30`, { botId: bot.id }) : [],
  ]);
  const [{ last }] = bot ? await q(`SELECT max(last_in_at) AS last FROM whatsapp_chats WHERE bot_id = :botId`, { botId: bot.id }) : [{ last: null }];
  const [{ today }] = await q(`SELECT count(*)::int AS today FROM trial_generations WHERE partner_id = :partnerId AND source = 'whatsapp' AND status = 'ok'
    AND created_at > now() - interval '24 hours'`, { partnerId });
  return {
    configured: evo.evolutionConfigured(),
    bot: bot ? { status: bot.status, phone: bot.phone, profileName: bot.profileName, enabled: bot.enabled, settings: settingsOf(bot), lastEventAt: bot.lastEventAt, lastMessageAt: last,
      photoStats: settingsOf(bot).photos ? await photoStats(bot).catch((e) => { console.warn("[whatsapp] fotos:", e.message); return null; }) : null } : null,
    defaults: DEFAULTS, generators: gens, tests: tests.map((t) => ({ ...t, error: noIp(t.error) })), waiting, testsToday: today,
    renew: await renew.renewOverview(partnerId, bot),
    appRenew: await appRenewStatusFor(partnerId),
  };
}

/** Cria (ou reaproveita) a instância e devolve o QR code para ler no celular. */
export async function connect(partnerId, actor) {
  if (!evo.evolutionConfigured()) throw new AppError(503, "WHATSAPP_NOT_CONFIGURED", "O WhatsApp ainda não foi ativado neste servidor.");
  let bot = await botOf(partnerId);
  if (!bot) {
    const name = `dtv-${partnerId.slice(0, 8)}-${crypto.randomBytes(3).toString("hex")}`;
    await exec(`INSERT INTO whatsapp_bots (partner_id, instance_name, webhook_secret, status) VALUES (:partnerId, :name, :secret, 'connecting')`,
      { partnerId, name, secret: crypto.randomBytes(24).toString("hex") });
    bot = await botOf(partnerId);
  }
  const state = await evo.connectionState(bot.instanceName);
  if (state === "missing") await evo.createInstance(bot.instanceName);
  await evo.setWebhook(bot.instanceName, `${evo.webhookBase()}/api/v1/whatsapp/webhook/${bot.id}/${bot.secret}`);
  if (state === "open") { await refreshProfile(bot); return { status: "connected" }; }
  const qr = await evo.connect(bot.instanceName);
  await exec(`UPDATE whatsapp_bots SET status = 'connecting', updated_at = now() WHERE id = :id`, { id: bot.id });
  await audit({ actor, action: "whatsapp.connect", entityType: "whatsapp_bot", entityId: bot.id });
  return { status: "connecting", qr: qr?.base64 || null, pairingCode: qr?.pairingCode || null };
}

/** O painel consulta enquanto mostra o QR: estado atual e QR novo quando o anterior vence. */
export async function poll(partnerId) {
  const bot = await botOf(partnerId);
  if (!bot) return { status: "disconnected" };
  const state = await evo.connectionState(bot.instanceName);
  if (state === "open") { await refreshProfile(bot); return { status: "connected", phone: (await botOf(partnerId)).phone }; }
  if (state === "missing") { await exec(`UPDATE whatsapp_bots SET status = 'disconnected' WHERE id = :id`, { id: bot.id }); return { status: "disconnected" }; }
  const qr = await evo.connect(bot.instanceName).catch(() => null);
  return { status: "connecting", qr: qr?.base64 || null, pairingCode: qr?.pairingCode || null };
}

async function refreshProfile(bot) {
  const info = await evo.fetchInstance(bot.instanceName);
  await exec(`UPDATE whatsapp_bots SET status = 'connected', phone = COALESCE(:phone, phone), profile_name = COALESCE(:name, profile_name), updated_at = now() WHERE id = :id`,
    { id: bot.id, phone: info?.phone || null, name: info?.profileName || null });
}

export async function disconnect(partnerId, actor) {
  const bot = await botOf(partnerId);
  if (!bot) return { status: "disconnected" };
  stopPhotos(bot);
  await evo.logout(bot.instanceName);
  await evo.removeInstance(bot.instanceName);
  await exec(`UPDATE whatsapp_bots SET status = 'disconnected', phone = NULL, profile_name = NULL, updated_at = now() WHERE id = :id`, { id: bot.id });
  await audit({ actor, action: "whatsapp.disconnect", entityType: "whatsapp_bot", entityId: bot.id });
  return { status: "disconnected" };
}

export async function saveSettings(partnerId, input, actor) {
  let bot = await botOf(partnerId);
  if (!bot) {
    await exec(`INSERT INTO whatsapp_bots (partner_id, instance_name, webhook_secret) VALUES (:partnerId, :name, :secret)`,
      { partnerId, name: `dtv-${partnerId.slice(0, 8)}-${crypto.randomBytes(3).toString("hex")}`, secret: crypto.randomBytes(24).toString("hex") });
    bot = await botOf(partnerId);
  }
  if (input.trialProviderId) {
    const [g] = await q(`SELECT 1 FROM trial_generators WHERE partner_id = :partnerId AND provider_id = :p`, { partnerId, p: input.trialProviderId });
    if (!g) throw new AppError(422, "TRIAL_NOT_CONFIGURED", "Esse DNS não tem gerador de teste. Configure em “DNS e códigos”.");
  }
  const { enabled, ...texts } = input;
  const settings = { ...(bot.settings || {}) };
  for (const [k, v] of Object.entries(texts)) {
    if (v === undefined) continue;
    if (v === null || v === "") delete settings[k]; else settings[k] = v;
  }
  await exec(`UPDATE whatsapp_bots SET settings = CAST(:s AS jsonb), enabled = COALESCE(:enabled, enabled), updated_at = now() WHERE id = :id`,
    { id: bot.id, s: JSON.stringify(settings), enabled: enabled ?? null });
  if (input.photos === false) await forgetPhotos(bot).catch((e) => { console.warn("[whatsapp] fotos:", e.message); return null; });
  await audit({ actor, action: "whatsapp.settings", entityType: "whatsapp_bot", entityId: bot.id, metadata: { enabled, keys: Object.keys(texts) } });
  return overview(partnerId);
}

export async function resumeChat(partnerId, chatId) {
  const rows = await q(`UPDATE whatsapp_chats c SET paused_until = NULL, wants_attendant_at = NULL, flow = NULL, flow_data = NULL, flow_at = NULL FROM whatsapp_bots b
    WHERE c.id = :chatId AND c.bot_id = b.id AND b.partner_id = :partnerId RETURNING c.id`, { chatId, partnerId });
  if (!rows.length) throw new AppError(404, "NOT_FOUND", "Conversa não encontrada.");
  return { ok: true };
}

/** Revendedor terminou o atendimento pelo painel: o bot se despede e só volta a falar quando o cliente escolher uma opção ou chamar. */
export async function closeChat(partnerId, chatId) {
  const [row] = await q(`SELECT c.id, c.jid, b.id AS "botId", b.instance_name AS "instanceName", b.settings FROM whatsapp_chats c JOIN whatsapp_bots b ON b.id = c.bot_id
    WHERE c.id = :chatId AND b.partner_id = :partnerId`, { chatId, partnerId });
  if (!row) throw new AppError(404, "NOT_FOUND", "Conversa não encontrada.");
  const s = settingsOf(row);
  await rest(row.id, Math.max(1, Math.min(168, Number(s.closedHours) || 24)));
  await say({ instanceName: row.instanceName }, row.jid, s.close);
  return { ok: true };
}

/* ------------------------------------------------------------------ webhook (mensagens que chegam) */

function textOf(message) {
  if (!message) return "";
  return message.conversation || message.extendedTextMessage?.text || message.buttonsResponseMessage?.selectedDisplayText
    || message.listResponseMessage?.title || message.templateButtonReplyMessage?.selectedDisplayText
    || message.imageMessage?.caption || message.videoMessage?.caption || "";
}

const phoneOf = (data) => {
  const alt = data?.key?.remoteJidAlt || data?.key?.senderPn || data?.senderPn || "";
  const jid = data?.key?.remoteJid || "";
  const digits = (alt.includes("@s.whatsapp.net") ? alt : jid).split("@")[0].replace(/\D/g, "");
  return digits.length >= 10 && digits.length <= 15 ? digits : null;
};

/** Valida o segredo da URL e trata o evento. Responde rápido; o trabalho segue em segundo plano. */
export async function handleWebhook(botId, secret, payload) {
  const [bot] = await q(`SELECT b.id, b.partner_id AS "partnerId", b.instance_name AS "instanceName", b.webhook_secret AS "secret", b.status, b.enabled, b.settings,
    p.name AS "partnerName" FROM whatsapp_bots b JOIN partners p ON p.id = b.partner_id WHERE b.id = :botId`, { botId }).catch(() => []);
  const event = String(payload?.event || "").toLowerCase().replace(/_/g, ".");
  const debug = process.env.WHATSAPP_DEBUG === "true";
  if (!bot || !secret || bot.secret.length !== secret.length || !crypto.timingSafeEqual(Buffer.from(bot.secret), Buffer.from(secret))) {
    if (debug) console.info(`[whatsapp] evento ${event || "?"} IGNORADO: ${bot ? "segredo da URL não confere" : "número não existe mais no DeltaTV"} (bot ${String(botId).slice(0, 8)})`);
    return false;
  }
  if (debug && event !== "messages.upsert") console.info(`[whatsapp] evento ${event || "?"} · ${bot.instanceName}${payload?.data?.state ? ` · estado=${payload.data.state}` : ""}`);
  // Foto de perfil: vem a cada mensagem e quando o cliente troca a foto.
  if (event === "contacts.update" || event === "contacts.upsert") { await contactPhotos(bot, [payload?.data].flat()).catch((e) => { console.warn("[whatsapp] fotos:", e.message); return null; }); return true; }
  void exec(`UPDATE whatsapp_bots SET last_event_at = now() WHERE id = :id`, { id: bot.id }).catch(() => {});
  if (event === "connection.update") {
    const state = payload?.data?.state;
    const status = state === "open" ? "connected" : state === "connecting" ? "connecting" : "disconnected";
    await exec(`UPDATE whatsapp_bots SET status = :status, updated_at = now() WHERE id = :id`, { id: bot.id, status });
    if (status === "connected") void refreshProfile(bot).catch(() => {});
    if (status === "disconnected" && bot.status === "connected") void alertDown(bot);
    return true;
  }
  const items0 = Array.isArray(payload?.data) ? payload.data : [payload?.data];
  // Diagnóstico (WHATSAPP_DEBUG=true no .env): o que chegou da Evolution, sem o texto das mensagens.
  if (process.env.WHATSAPP_DEBUG === "true") {
    for (const d of items0) console.info(`[whatsapp] evento ${event} · ${bot.instanceName} · jid=${String(d?.key?.remoteJid || "-").replace(/^(\d{4})\d+/, "$1…")} · fromMe=${!!d?.key?.fromMe} · tipo=${d?.messageType || Object.keys(d?.message || {})[0] || "-"}`);
  }
  if (event !== "messages.upsert") return true;
  const items = items0;
  for (const data of items) {
    // Ao reconectar, o WhatsApp pode entregar de novo uma mensagem já respondida.
    if (data?.key?.id && !firstTime(`${bot.id}:${data.key.id}`)) continue;
    await onMessage(bot, data).catch((e) => console.warn("[whatsapp] falha ao responder:", e.message));
  }
  return true;
}

const handled = new Map();
function firstTime(id) {
  if (handled.has(id)) return false;
  handled.set(id, 1);
  if (handled.size > 5000) for (const k of [...handled.keys()].slice(0, 1000)) handled.delete(k);
  return true;
}
const LATE_HOURS = 1;

/** A opção do menu que a mensagem pede, pelo número ou por palavras. */
function pickOf(t) {
  if (t === "5" || /\brenov|\bpagar\b|\bpagamento\b|\bpix\b|mensalidade|assinatura|\bassinar\b|\bcontratar\b/.test(t)) return "5";
  if (t === "1" || /\bteste\b|\btestar\b|\bgratis\b/.test(t)) return "1";
  if (t === "2" || /instal|baixar|\bapp\b|aplicativo|download|\bativar\b|(por|colocar|botar|ver|assistir) na (minha )?tv/.test(t)) return "2";
  if (t === "3" || /atendente|humano|pessoa|falar com|suporte|ajuda/.test(t)) return "3";
  return CLOSE.test(t) ? "4" : null;
}

async function onMessage(bot, data) {
  const jid = data?.key?.remoteJid || "";
  if (!jid || jid.endsWith("@g.us") || jid === "status@broadcast" || jid.endsWith("@newsletter") || jid.endsWith("@broadcast")) return;
  const s = settingsOf(bot);
  const pauseHours = Math.max(1, Math.min(72, Number(s.pauseHours) || 12));
  const at = Number(data?.messageTimestamp) || 0; // segundos
  const late = at ? Math.max(0, Date.now() / 1000 - at) / 3600 : 0; // horas de atraso
  // Mensagem que a própria revenda mandou pelo celular (não pelo bot): o bot fica quieto nesta conversa.
  if (data?.key?.fromMe) {
    if (wasSentByBot(data.key.id) || late >= pauseHours) return;
    await exec(`INSERT INTO whatsapp_chats (bot_id, jid, phone, paused_until) VALUES (:botId, :jid, :phone, now() + (:h * interval '1 hour'))
      ON CONFLICT (bot_id, jid) DO UPDATE SET paused_until = GREATEST(COALESCE(whatsapp_chats.paused_until, now()), EXCLUDED.paused_until)`,
    { botId: bot.id, jid, phone: phoneOf(data), h: pauseHours - late });
    return;
  }
  if (!bot.enabled) return;
  // Mensagem chegando prova que o número está conectado, mesmo que o aviso de conexão tenha se perdido.
  if (bot.status !== "connected") await exec(`UPDATE whatsapp_bots SET status = 'connected', updated_at = now() WHERE id = :id`, { id: bot.id });
  // Mensagem que ficou presa enquanto o número não recebia: responder agora seria fora de hora e em massa. Avisa a revenda.
  if (late >= LATE_HOURS) {
    await alertPartner(bot.partnerId, { kind: "whatsapp", severity: "important", title: "Mensagens antigas chegaram agora", key: `wa-late:${bot.id}:${new Date().toISOString().slice(0, 10)}`,
      message: "Alguns clientes escreveram enquanto o WhatsApp não estava recebendo, e as mensagens só chegaram agora. O bot não respondeu as que têm mais de 1 hora: abra o WhatsApp no celular e responda.", link: "#/whatsapp" });
    return;
  }
  const text = textOf(data.message);
  const name = String(data.pushName || "").slice(0, 120) || null;
  const [chat] = await q(`INSERT INTO whatsapp_chats (bot_id, jid, phone, name, last_in_at, messages) VALUES (:botId, :jid, :phone, :name, now(), 1)
    ON CONFLICT (bot_id, jid) DO UPDATE SET last_in_at = now(), messages = whatsapp_chats.messages + 1,
      name = COALESCE(EXCLUDED.name, whatsapp_chats.name), phone = COALESCE(EXCLUDED.phone, whatsapp_chats.phone)
    RETURNING id, phone, name, paused_until AS "pausedUntil", last_menu_at AS "lastMenuAt", messages, flow, flow_data AS "flowData", flow_at AS "flowAt"`,
  { botId: bot.id, jid, phone: phoneOf(data), name });
  const t = norm(text);
  const paused = chat.pausedUntil && new Date(chat.pausedUntil) > new Date();
  if (paused) {
    if (["menu", "0", "voltar", "bot"].includes(t)) await exec(`UPDATE whatsapp_chats SET paused_until = NULL, wants_attendant_at = NULL WHERE id = :id`, { id: chat.id });
    else return;
  }
  // No meio da renovação (escolher TV, mandar MAC, escolher plano): a resposta é desse passo. "menu"/"0" volta ao início.
  if (["menu", "0", "voltar", "inicio", "cancelar"].includes(t)) { if (chat.flow) await renew.clearFlow(chat.id); chat.flow = null; }
  else if (renew.flowActive(chat) && chat.flow === "tv_system" && await onTvSystem(bot, chat, jid, t, text)) return;
  else if (renew.flowActive(chat) && await renew.onFlowMessage(bot, chat, jid, s, t, text)) return;

  const first = (chat.name || name || "").split(" ")[0];
  const vars = { nome: first ? `, ${first}` : "", revenda: bot.partnerName || "nossa revenda" };

  const closedHours = Math.max(1, Math.min(168, Number(s.closedHours) || 24));
  const idle = resting(chat);
  if (idle && (THANKS.test(t) || JUST_THANKS.test(t) || (CLOSE.test(t) && t !== "4"))) return; // já se despediu: não responde de novo
  if (chat.flow === "rest" && (!idle || GREETING.test(t) || pickOf(t))) await renew.clearFlow(chat.id);
  else if (idle) return;
  // 4 / "encerrar": despede e descansa.
  if (CLOSE.test(t)) { await rest(chat.id, closedHours); return say(bot, jid, s.close); }
  // "obrigado", "ok", "👍"… depois de ser atendido: agradece uma vez e encerra, sem mandar o menu de novo.
  if (THANKS.test(t) && chat.messages > 1) { await rest(chat.id, closedHours); return say(bot, jid, s.thanks); }

  const pick = pickOf(t);
  if (pick === "5") return renew.startRenew(bot, chat, jid, s);
  if (pick === "1") return trialFor(bot, chat, jid, s);
  if (pick === "2") return askTvSystem(bot, chat, jid, s);
  if (pick === "3") {
    await exec(`UPDATE whatsapp_chats SET paused_until = now() + (:h * interval '1 hour'), wants_attendant_at = now() WHERE id = :id`, { id: chat.id, h: pauseHours });
    await say(bot, jid, s.attendant);
    await alertPartner(bot.partnerId, { kind: "whatsapp", severity: "important", title: "Cliente quer falar com você",
      message: `${chat.name || name || "Um cliente"} (${formatPhone(chat.phone)}) pediu atendente no WhatsApp.`, link: "#/whatsapp",
      key: `wa-attendant:${chat.id}:${new Date().toISOString().slice(0, 13)}` });
    return;
  }
  // Qualquer outra coisa: boas-vindas + menu, sem repetir em sequência (pedir "menu" mostra sempre).
  const asked = ["menu", "0", "voltar", "inicio"].includes(t) || (idle && GREETING.test(t));
  if (!asked && chat.lastMenuAt && Date.now() - new Date(chat.lastMenuAt).getTime() < MENU_COOLDOWN_MS) return;
  await exec(`UPDATE whatsapp_chats SET last_menu_at = now() WHERE id = :id`, { id: chat.id });
  const intro = chat.messages <= 1 || !chat.lastMenuAt || Date.now() - new Date(chat.lastMenuAt).getTime() > 6 * 3600e3 ? `${fill(s.welcome, vars)}\n\n` : "";
  // Menu padrão ganha a opção 5 quando a renovação pelo WhatsApp está ligada (menu personalizado fica como a revenda escreveu).
  const menu = s.menu === DEFAULTS.menu && renew.renewSettings(bot).enabled ? `${s.menu}\n5️⃣ Assinar ou renovar` : s.menu;
  await say(bot, jid, `${intro}${menu}`);
}

/** Opção 2: "Ativar canais na TV". Pergunta o aparelho e manda o passo a passo dele com o link que sobe a lista. */
async function askTvSystem(bot, chat, jid, s) {
  await exec(`UPDATE whatsapp_chats SET flow = 'tv_system', flow_data = NULL, flow_at = now() WHERE id = :id`, { id: chat.id });
  return say(bot, jid, `${s.install}\n\n*Qual é o seu aparelho?* Mande só o número:\n\n${systemsText()}\n\nPara voltar, digite *menu*.`);
}
/** Devolve true se a resposta era desta pergunta. */
async function onTvSystem(bot, chat, jid, t, raw) {
  const sys = systemOf(raw);
  if (!sys) {
    if (!/^\d+$/.test(t) && !/\btv\b|televis|tcl|semp|philips|aoc/.test(t)) { await renew.clearFlow(chat.id); return false; } // mudou de assunto
    await say(bot, jid, /^\d+$/.test(t) ? "Não tem esse número na lista 🙂 Mande de 1 a 8, ou *menu* para voltar." : "Essa marca pode ter mais de um sistema 🙂 Quando você liga a TV, aparece *Roku*, *Google TV* ou *Android TV*? Mande o número da lista (se não souber, *8*).");
    return true;
  }
  if (sys.id === "unknown") {
    await say(bot, jid, "Sem problema! 😊 Olhe o que aparece *quando a TV liga*:\n\n• *Roku* → mande *5*\n• *Google TV* ou *Android TV* → mande *1*\n• *Fire TV* → mande *2*\n• Marca *Samsung* → mande *3*\n• Marca *LG* → mande *4*\n\nContinua com dúvida? Digite *menu* e depois *3* para falar com o atendente.");
    return true;
  }
  const phone = chat.phone || jid.slice(0, 30);
  const [steps, link] = await Promise.all([stepsFor(sys.id), renew.clientsByPhone(bot.partnerId, phone).then((c) => tvLinkFor({ partnerId: bot.partnerId, phone, jid }, c)).catch((e) => { console.warn("[tv-link] buscar:", e.message); return null; })]);
  const device = ["android"].includes(sys.id) ? "no celular" : sys.id === "computer" ? "no computador" : "na TV";
  const list = steps.map((x, i) => `*${i + 1}.* ${x}`).join("\n\n");
  await say(bot, jid, `📺 *${sys.label}: passo a passo*\n\n${list}\n\n*${steps.length + 1}.* Quando o DeltaTV abrir, vai aparecer um *QR Code* e o *MAC* na tela. ${sys.id === "android" ? "📸 *Tire um print dessa tela* (aperte juntos o botão de *ligar* e o de *baixar o volume*)." : "Deixe assim."}`);
  if (link?.url) await say(bot, jid, sys.id === "android" // o QR está na tela deste mesmo celular: o cliente abre o print dela
    ? `👇 *Último passo, depois do print:*\n\n*1.* Toque neste link:\n${link.url}?c=1\n\n*2.* Toque em *Abrir o print do QR Code* e escolha o print na sua galeria.\n\n*3.* Volte ao app *DeltaTV*: os canais já vão estar lá ✨\n\nSe preferir, no lugar do print dá para digitar o *MAC*. O link é só seu, não compartilhe.`
    : `👇 *Último passo:* com o DeltaTV aberto ${device}, toque neste link aqui no celular e *aponte a câmera para o QR Code* (ou digite o MAC):\n\n${link.url}\n\nOs canais entram na hora ✨ O link é só seu, não compartilhe.`);
  else if (link?.active) await say(bot, jid, "ℹ️ Você já tem uma TV ativa. Se só reinstalou o app *na mesma TV*, os canais voltam sozinhos.\n\nPara *trocar de TV* ou usar *em mais uma*, digite *menu* e depois *3* para falar com o atendente.");
  else await say(bot, jid, "Ainda não tenho um acesso liberado para o seu número. Digite *menu* e depois *1* para pegar o teste grátis, ou *3* para falar com o atendente.");
  // Continua perguntando: quem errou o aparelho manda outro número.
  await exec(`UPDATE whatsapp_chats SET flow_at = now() WHERE id = :id`, { id: chat.id });
  return true;
}

/** Opção 1: gera o teste no painel IPTV e manda código + usuário + senha. */
async function trialFor(bot, chat, jid, s) {
  const partnerId = bot.partnerId;
  let gen;
  try { gen = await loadGenerator(partnerId, s.trialProviderId || null); }
  catch { return say(bot, jid, "No momento os testes estão indisponíveis. Digite *3* para falar com o atendente."); }
  const { g, cfg } = gen;
  if (!g.enabled) return say(bot, jid, "No momento os testes estão indisponíveis. Digite *3* para falar com o atendente.");
  const phone = chat.phone || jid.slice(0, 30);
  if (phone) {
    const [prev] = await q(`SELECT created_at AS "createdAt" FROM trial_generations WHERE partner_id = :partnerId AND phone = :phone AND status = 'ok'
      AND created_at > now() - (:days * interval '1 day') ORDER BY created_at DESC LIMIT 1`, { partnerId, phone, days: g.cooldownDays });
    if (prev) return say(bot, jid, `Você já fez um teste em ${new Date(prev.createdAt).toLocaleDateString("pt-BR", { timeZone: "America/Fortaleza" })} 🙂\n${renew.renewSettings(bot).enabled ? "Para assinar e continuar com o mesmo acesso, digite *5*. Para tirar dúvidas, digite *3*." : "Para assinar ou tirar dúvidas, digite *3* e fale com o atendente."}`);
  }
  const [{ n }] = await q(`SELECT count(*)::int AS n FROM trial_generations WHERE partner_id = :partnerId AND status = 'ok' AND NOT is_check
    AND created_at > now() - interval '24 hours'`, { partnerId });
  if (n >= g.dailyLimit) return say(bot, jid, "Os testes de hoje já acabaram 😕 Digite *3* para falar com o atendente.");
  const [code] = await q(`SELECT code FROM partner_codes WHERE partner_id = :partnerId AND provider_id = :providerId AND deleted_at IS NULL
    AND status = 'active' AND (expires_at IS NULL OR expires_at > now()) ORDER BY created_at DESC LIMIT 1`, { partnerId, providerId: g.providerId });
  if (!code) return say(bot, jid, "No momento os testes estão indisponíveis. Digite *3* para falar com o atendente.");

  await say(bot, jid, "⏳ Gerando seu teste, só um instante…");
  let creds;
  try {
    // No WhatsApp dá para esperar mais: o cliente já recebeu "Gerando seu teste…".
    creds = await callPanel(g.panelType, cfg, { hours: g.hours, maxConnections: g.maxConnections, phone: phone || "", name: chat.name || "", maxWaitMs: 150_000 });
    await note(g.id, true);
  } catch (e) {
    await note(g.id, false, e.message);
    await logRun({ partnerId, generatorId: g.id, providerId: g.providerId, phone, clientName: chat.name, source: "whatsapp", status: "error", error: e.message?.slice(0, 300) });
    // O cliente NÃO recebe o motivo técnico: o bot passa a conversa para a revenda, que conversa com ele.
    await exec(`UPDATE whatsapp_chats SET paused_until = now() + (:h * interval '1 hour'), wants_attendant_at = now() WHERE id = :id`,
      { id: chat.id, h: Math.max(1, Math.min(72, Number(s.pauseHours) || 12)) });
    await alertPartner(partnerId, { kind: "whatsapp", severity: "important", title: "Teste não saiu — fale com o cliente",
      message: `${chat.name || "Cliente"} (${formatPhone(phone)}) pediu teste no WhatsApp e o painel IPTV recusou. O bot passou a conversa para você. Motivo: ${e.message}`.slice(0, 600),
      link: "#/whatsapp", key: `wa-trialfail:${chat.id}:${new Date().toISOString().slice(0, 13)}` });
    return say(bot, jid, s.trialFail);
  }
  await logRun({ partnerId, generatorId: g.id, providerId: g.providerId, phone, clientName: chat.name, source: "whatsapp", status: "ok", username: creds.username });
  const { endsAt: ends, hours } = trialEnd(creds, g.hours);
  const fim = ends.toLocaleString("pt-BR", { timeZone: "America/Fortaleza", hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" }).replace(",", " às");
  await createTvLink({ partnerId, providerId: g.providerId, phone, jid, username: creds.username, password: creds.password, endsAt: ends }).catch((e) => console.warn("[tv-link] criar:", e.message));
  // Mensagem personalizada sem os dados de acesso: o cliente receberia o teste sem conseguir entrar.
  let trialText = s.trial;
  for (const [k, label] of [["codigo", "🔑 Código"], ["usuario", "👤 Usuário"], ["senha", "🔒 Senha"]]) if (!trialText.includes(`{${k}}`)) trialText += `\n${label}: {${k}}`;
  // Mensagem personalizada antiga não fala do passo a passo: a dica entra no fim.
  if (!/\*2\*/.test(trialText)) trialText += "\n\n📺 Quer ajuda para pôr na TV, sem digitar usuário nem senha? Mande *2*.";
  if (renew.renewSettings(bot).enabled && !/\b5\b/.test(trialText)) trialText += "\n\n💳 *Gostou?* Para assinar e continuar com o mesmo acesso, sem trocar nada na TV, digite *5*.";
  await say(bot, jid, fill(trialText, { horas: String(hours), codigo: code.code, usuario: creds.username, senha: creds.password, fim }));
  await alertPartner(partnerId, { kind: "whatsapp", severity: "info", title: "Novo teste pelo WhatsApp",
    message: `${chat.name || "Cliente"} (${formatPhone(phone)}) pegou um teste de ${hours} h. Usuário ${creds.username}.`, link: "#/whatsapp" });
}

export const _test = { textOf, phoneOf, norm };

/** Cadastro do bot da conta. Preços e recebimento podem ser configurados antes de conectar o número: cria ainda desconectado. */
export async function ensureBot(partnerId) {
  const b = await botOf(partnerId);
  if (b) return b;
  await exec(`INSERT INTO whatsapp_bots (partner_id, instance_name, webhook_secret) VALUES (:partnerId, :name, :secret) ON CONFLICT (partner_id) DO NOTHING`,
    { partnerId, name: `dtv-${partnerId.slice(0, 8)}-${crypto.randomBytes(3).toString("hex")}`, secret: crypto.randomBytes(24).toString("hex") });
  return botOf(partnerId);
}

export async function saveRenew(partnerId, input, actor) {
  const b = await ensureBot(partnerId);
  const r = await renew.saveRenewSettings(partnerId, b.id, input, actor);
  return { ...(await overview(partnerId)), mpAccount: r.account };
}
