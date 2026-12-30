/**
 * Fotos de perfil dos clientes no Revenda Pro (novidade `fotos-whatsapp`). Ligadas por padrão; a revenda desliga em WhatsApp > Fotos dos clientes.
 * Guarda só o LINK da foto (whatsapp_photos); a imagem vai do WhatsApp direto para o navegador.
 * Cada cliente é consultado UMA vez. Depois disso o link só muda quando a Evolution manda um novo (CONTACTS_UPDATE / CONTACTS_UPSERT):
 * vem a cada mensagem do cliente e quando o WhatsApp avisa que ele trocou a foto. Link vencido vira iniciais até o cliente escrever,
 * ou até a revenda usar "Atualizar fotos" (uma vez por semana), que passa pela mesma fila lenta e pelo mesmo limite do dia.
 * O painel manda os ids das fichas, nunca o número: só dá para consultar clientes da própria conta.
 */
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { AppError } from "../../shared/errors.js";
import { featureOn } from "../features/features.service.js";
import * as evo from "./evolution.client.js";
import { addressesOf, afterLookup, createPhotoQueue, phoneKey, safePhotoUrl } from "./photo-book.js";
import { jidOf } from "./send.js";

const REFRESH_DAYS = 7;
const USED = `CASE WHEN photos_day = :day THEN photos_used ELSE 0 END AS used`;
const FEATURE = "fotos-whatsapp";
const q = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const exec = (sql, replacements) => sequelize.query(sql, { replacements });
const keyOf = (phone) => { const jid = jidOf(phone); return jid ? phoneKey(jid.split("@")[0]) : null; };
export const photosOn = (settings) => settings?.photos !== false;
const ms = (v) => (v ? new Date(v).getTime() : null);
const at = (v) => (v ? new Date(v).toISOString() : null);

async function savedOf(botId, phones) {
  if (phones && !phones.length) return new Map();
  const rows = await q(`SELECT phone, jid, url, expires_at AS "expiresAt", misses, failed, checked_at AS "checkedAt", next_check_at AS "nextCheckAt" FROM whatsapp_photos
    WHERE bot_id = :botId ${phones ? "AND phone IN (:phones)" : ""}`, { botId, phones });
  return new Map(rows.map((r) => [r.phone, { ...r, expiresAt: ms(r.expiresAt), checkedAt: ms(r.checkedAt), nextCheckAt: ms(r.nextCheckAt) }]));
}

async function store(botId, phone, before, result) {
  const r = afterLookup(before, result, Date.now());
  await exec(`INSERT INTO whatsapp_photos (bot_id, phone, jid, url, expires_at, misses, failed, checked_at, next_check_at)
    VALUES (:botId, :phone, :jid, :url, :expiresAt, :misses, :failed, now(), :nextCheckAt)
    ON CONFLICT (bot_id, phone) DO UPDATE SET jid = EXCLUDED.jid, url = EXCLUDED.url, expires_at = EXCLUDED.expires_at, misses = EXCLUDED.misses,
      failed = EXCLUDED.failed, checked_at = now(), next_check_at = EXCLUDED.next_check_at`,
  { botId, phone, jid: r.jid, url: r.url, misses: r.misses, failed: r.failed, expiresAt: at(r.expiresAt), nextCheckAt: at(r.nextCheckAt) });
}

// Só para os testes automáticos não esperarem o intervalo real.
const fast = process.env.NODE_ENV !== "production" && process.env.WHATSAPP_PHOTOS_FAST === "true";
const today = () => new Date().toISOString().slice(0, 10);
const queue = createPhotoQueue({
  ...(fast && { gapMs: 20, jitterMs: 0, slowGapMs: 20, slowJitterMs: 0 }),
  async lookup(instanceName, jid) {
    await exec(`UPDATE whatsapp_bots SET photos_used = CASE WHEN photos_day = :day THEN photos_used + 1 ELSE 1 END, photos_day = :day WHERE instance_name = :instanceName`, { instanceName, day: today() });
    return evo.profilePicture(instanceName, jid);
  },
  async save(instanceName, phone, result) {
    const [bot] = await q(`SELECT id, settings FROM whatsapp_bots WHERE instance_name = :instanceName`, { instanceName });
    if (!bot || !photosOn(bot.settings)) return; // desligou no meio do caminho
    await store(bot.id, phone, (await savedOf(bot.id, [phone])).get(phone), result);
  },
});
const toAsk = (phones, saved) => phones.filter((p) => !saved.has(p) || (saved.get(p).nextCheckAt !== null && saved.get(p).nextCheckAt <= Date.now())).map((phone) => ({ phone, forms: addressesOf(phone, saved.get(phone)?.jid) }));

/** { enabled, connected, photos: { [clientId]: url | null }, pending }. Responde na hora com o que está guardado. */
export async function clientPhotos(partnerId, clientIds) {
  const [bot] = await q(`SELECT id, instance_name AS "instanceName", status, settings, ${USED} FROM whatsapp_bots WHERE partner_id = :partnerId`, { partnerId, day: today() });
  const connected = bot?.status === "connected";
  if (!bot || !photosOn(bot.settings) || !evo.evolutionConfigured()) return { enabled: false, connected, photos: {}, pending: 0 };
  const rows = await q(`SELECT id, phone FROM reseller_clients WHERE partner_id = :partnerId AND id IN (:clientIds) AND phone IS NOT NULL`, { partnerId, clientIds });
  const wanted = rows.map((r) => ({ id: r.id, phone: keyOf(r.phone) })).filter((r) => r.phone);
  const phones = [...new Set(wanted.map((r) => r.phone))];
  const saved = await savedOf(bot.id, phones);
  queue.usedToday(bot.instanceName, bot.used);
  const waiting = connected ? queue.add(bot.instanceName, toAsk(phones, saved)) : new Set();
  const usable = (s) => (s.url && (!s.expiresAt || s.expiresAt > Date.now()) ? s.url : null);
  return { enabled: true, connected, pending: phones.filter((p) => waiting.has(p) && !saved.has(p)).length,
    photos: Object.fromEntries(wanted.filter((w) => saved.has(w.phone)).map((w) => [w.id, usable(saved.get(w.phone))])) };
}

/** Aviso da Evolution com a foto de um ou mais contatos. Só interessa quem é cliente desta revenda; o resto é ignorado e não é guardado. */
export async function contactPhotos(bot, contacts) {
  if (!photosOn(bot.settings) || !(await featureOn(FEATURE, bot.partnerId))) return 0;
  const list = contacts.filter((c) => /@(s\.whatsapp\.net|lid)$/.test(c?.remoteJid || "")).slice(0, 5000);
  const lids = list.map((c) => c.remoteJid).filter((j) => j.endsWith("@lid"));
  // @lid esconde o número: só dá para saber quem é se a pessoa já conversou com o robô.
  const known = new Map((lids.length ? await q(`SELECT jid, phone FROM whatsapp_chats WHERE bot_id = :botId AND jid IN (:lids) AND phone IS NOT NULL`, { botId: bot.id, lids }) : []).map((r) => [r.jid, r.phone]));
  const news = new Map();
  for (const c of list) {
    const phone = keyOf(c.remoteJid.endsWith("@lid") ? known.get(c.remoteJid) : c.remoteJid.split("@")[0].split(":")[0]);
    if (phone && (safePhotoUrl(c.profilePicUrl) || !news.has(phone))) news.set(phone, { url: safePhotoUrl(c.profilePicUrl), jid: c.remoteJid });
  }
  if (!news.size) return 0;
  const clients = await q(`SELECT DISTINCT phone FROM reseller_clients WHERE partner_id = :partnerId AND right(regexp_replace(phone, '\\D', '', 'g'), 8) IN (:ends)`,
    { partnerId: bot.partnerId, ends: [...new Set([...news.keys()].map((p) => p.slice(-8)))] });
  const mine = [...new Set(clients.map((c) => keyOf(c.phone)))].filter((p) => news.has(p));
  const saved = await savedOf(bot.id, mine);
  const path = (u) => u && new URL(u).pathname;
  let n = 0;
  for (const phone of mine) {
    const { url, jid } = news.get(phone), old = saved.get(phone);
    if (url) {
      // Mesma foto conferida há pouco: não precisa gravar de novo a cada mensagem.
      if (old && path(old.url) === path(url) && old.checkedAt > Date.now() - 6 * 3_600_000) continue;
      await store(bot.id, phone, old, { url, jid }); n += 1;
    // Veio sem foto: pode ter tirado, escondido ou falhado. Só apaga se vier vazio duas vezes seguidas, com 10 min entre elas.
    } else if (old?.url && old.checkedAt < Date.now() - 600_000) { await store(bot.id, phone, old, {}); n += 1; }
  }
  return n;
}

/** Busca adiantada (scheduler, a cada 5 min): deixa as fotos prontas antes de a revenda abrir a tela e apaga links de quem não é mais cliente. */
export async function preloadPhotos() {
  if (!evo.evolutionConfigured()) return;
  const bots = await q(`SELECT id, partner_id AS "partnerId", instance_name AS "instanceName", settings, ${USED} FROM whatsapp_bots WHERE status = 'connected'`, { day: today() });
  for (const bot of bots) {
    if (!photosOn(bot.settings) || !(await featureOn(FEATURE, bot.partnerId))) continue;
    const rows = await q(`SELECT DISTINCT phone FROM reseller_clients WHERE partner_id = :partnerId AND phone IS NOT NULL`, { partnerId: bot.partnerId });
    const phones = [...new Set(rows.map((r) => keyOf(r.phone)).filter(Boolean))];
    const saved = await savedOf(bot.id);
    const gone = [...saved.keys()].filter((p) => !phones.includes(p));
    if (gone.length) await exec(`DELETE FROM whatsapp_photos WHERE bot_id = :botId AND phone IN (:gone)`, { botId: bot.id, gone });
    queue.usedToday(bot.instanceName, bot.used);
    // Primeiro quem nunca foi consultado.
    queue.add(bot.instanceName, toAsk(phones, saved).sort((a, b) => saved.has(a.phone) - saved.has(b.phone)).slice(0, 150), { ahead: true });
  }
}

/** Botão "Atualizar fotos": marca todos para conferir de novo. Nada é consultado na hora: vai pela fila lenta, dentro do limite do dia. */
export async function refreshPhotos(partnerId) {
  const [bot] = await q(`SELECT id, status, settings FROM whatsapp_bots WHERE partner_id = :partnerId`, { partnerId });
  if (!bot || !photosOn(bot.settings)) throw new AppError(409, "PHOTOS_OFF", "Ligue as fotos dos clientes primeiro.");
  if (bot.status !== "connected") throw new AppError(409, "WHATSAPP_DISCONNECTED", "Conecte o número do WhatsApp primeiro.");
  const [ok] = await q(`UPDATE whatsapp_bots SET photos_refreshed_at = now() WHERE id = :botId AND (photos_refreshed_at IS NULL OR photos_refreshed_at <= now() - interval '${REFRESH_DAYS} days') RETURNING id`, { botId: bot.id });
  if (!ok) throw new AppError(429, "PHOTOS_REFRESH_WAIT", "As fotos já foram atualizadas nos últimos 7 dias. Espere um pouco para proteger o seu número.");
  await exec(`UPDATE whatsapp_photos SET next_check_at = now() WHERE bot_id = :botId`, { botId: bot.id });
  return { ok: true };
}

/** Só números, para a revenda saber se está funcionando. */
export async function photoStats(bot) {
  const [c] = await q(`SELECT count(url)::int AS found, count(*) FILTER (WHERE url IS NULL AND NOT failed)::int AS none, count(*) FILTER (WHERE url IS NULL AND failed)::int AS failed,
    count(*) FILTER (WHERE next_check_at <= now())::int AS due FROM whatsapp_photos WHERE bot_id = :botId`, { botId: bot.id });
  const [b] = await q(`SELECT photos_refreshed_at + interval '${REFRESH_DAYS} days' AS next, ${USED} FROM whatsapp_bots WHERE id = :botId`, { botId: bot.id, day: today() });
  queue.usedToday(bot.instanceName, b.used);
  const { due, ...counts } = c, s = queue.stats(bot.instanceName);
  return { ...counts, ...s, waiting: Math.max(s.waiting, due), nextRefreshAt: b.next && new Date(b.next) > new Date() ? b.next : null };
}
/** Desconectou o número: para a fila e mantém os links, para não consultar todo mundo de novo ao reconectar. */
export const stopPhotos = (bot) => queue.forget(bot.instanceName);
/** Desligou as fotos: para a fila e apaga os links. */
export async function forgetPhotos(bot) {
  queue.forget(bot.instanceName);
  await exec(`DELETE FROM whatsapp_photos WHERE bot_id = :botId`, { botId: bot.id });
}
