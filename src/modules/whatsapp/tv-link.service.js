/*
 * Link único do cliente para pôr os canais na TV sozinho: abre no celular, lê o QR da TV (ou digita o MAC) e a lista sobe na hora
 * pelo WebSocket que o app já deixa aberto.
 *
 * Cuidados:
 *  - usuário e senha ficam só no servidor; o link é um código de 128 bits, vale 30 dias e serve para uma TV;
 *  - a TV precisa estar LIGADA com o app aberto: quem só adivinha um MAC não põe lista na TV de ninguém;
 *  - TV que já tem a lista de OUTRO cliente desta revenda nunca é trocada por aqui.
 */
import crypto from "node:crypto";
import { QueryTypes } from "sequelize";
import { env } from "../../config/env.js";
import { sequelize } from "../../db/sequelize.js";
import { Device } from "../../db/models/index.js";
import { audit } from "../../shared/audit.js";
import { AppError } from "../../shared/errors.js";
import { decryptSecret, encryptSecret } from "../../shared/crypto.js";
import { normalizeMac } from "../../shared/mac.js";
import { broadcastDeviceHint, isDeviceConnected } from "../../realtime/device-channel.js";
import { broadcastChange } from "../../realtime/socket.js";
import * as clientSvc from "../clients/client.service.js";
import { resolvePairing } from "../devices/registration.service.js";
import * as reseller from "../devices/reseller-devices.service.js";
import { alertPartner } from "../notifications/alerts.service.js";
import { formatPhone, say } from "./send.js";
import { onTvActivated } from "./trial-buy.service.js";

const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const exec = (sql, replacements) => sequelize.query(sql, { replacements });
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");
// Usado, o link vai para a lixeira. Ele ainda abre por 1 hora, só para quem ativou a TV errada corrigir.
const FIX = "(mac IS NULL OR used_at > now() - interval '1 hour')";
const DAYS = 30; const MAX_MOVES = 5; const FRESH_MS = 3 * 60_000;
// DeltaTV no próprio celular: ao sair dele para abrir o link, o app para de falar com o servidor. Vale quem abriu há pouco.
const PHONE_MS = 60 * 60_000;
const TOKEN = /^[A-Za-z0-9_-]{22}$/;
const urlOf = (token) => (env.tvLinkUrl ? `${env.tvLinkUrl}/${token}` : `${env.publicBaseUrl}/ativar/${token}`);
const last8 = (p) => String(p || "").replace(/\D/g, "").slice(-8);

/** Cria o link de um acesso. Devolve o endereço. */
export async function createTvLink({ partnerId, providerId, phone, jid = null, username, password, endsAt = null }) {
  const token = crypto.randomBytes(16).toString("base64url");
  await exec(`DELETE FROM tv_links WHERE expires_at < now() - interval '7 days'`, {}).catch(() => {}); // vencidos somem sozinhos
  await exec(`INSERT INTO tv_links (partner_id, provider_id, phone, jid, username, credentials_enc, token_hash, token_enc, trial_ends_at, expires_at)
    VALUES (:partnerId, :providerId, :phone, :jid, :username, :cred, :hash, :token, :endsAt, now() + interval '${DAYS} days')`,
  { partnerId, providerId, phone, jid, username, cred: encryptSecret(JSON.stringify({ username, password })), hash: sha(token), token: encryptSecret(token), endsAt });
  return urlOf(token);
}

/** Link para este telefone: o do último teste, ou um novo para cliente cadastrado que está sem TV ativa. { url } | { active: true } | null */
export async function tvLinkFor({ partnerId, phone, jid }, clients = []) {
  const [l] = await q(`SELECT token_enc AS enc, partner_id AS "partnerId", trial_ends_at AS "endsAt", mac FROM tv_links WHERE partner_id = :partnerId AND phone = :phone AND expires_at > now() AND ${FIX} AND activations < ${MAX_MOVES} ORDER BY created_at DESC LIMIT 1`, { partnerId, phone });
  if (l && !(await ended(l))) try { return { url: urlOf(decryptSecret(l.enc)) }; } catch { /* chave trocada: tenta criar outro */ }
  if (!clients.length) return null;
  const acts = await q(`SELECT a.status, a.provider_id AS "providerId", a.credentials_enc AS enc FROM activations a WHERE a.partner_id = :partnerId AND a.credentials_enc IS NOT NULL
      AND upper(trim(a.mac)) IN (SELECT upper(trim(m.mac)) FROM reseller_clients c JOIN reseller_clients m ON m.partner_id = c.partner_id AND (m.id = c.id OR (c.group_id IS NOT NULL AND m.group_id = c.group_id)) WHERE c.id IN (:ids))
      ORDER BY a.activated_at DESC`, { partnerId, ids: clients.map((c) => c.id) });
  // Mais uma TV (ou trocar de TV) mexe com o que o cliente contratou: isso é com a revenda.
  if (acts.some((a) => a.status !== "revoked")) return { active: true };
  return null;
}

/* ------------------------------------------------------------------ painel da revenda */

// Link usado sai daqui e vai para a lixeira do admin. Acabou = venceu o prazo do link ou do teste sem o cliente usar.
const OPEN = "l.mac IS NULL"; const OVER = "(l.expires_at <= now() OR COALESCE(l.trial_ends_at <= now(), false))";
const CHAT_NAME = "(SELECT ch.name FROM whatsapp_chats ch JOIN whatsapp_bots b ON b.id = ch.bot_id WHERE b.partner_id = l.partner_id AND ch.jid = l.jid LIMIT 1)";
const metaOf = (page, pageSize, total) => ({ page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) });
/** Links desta revenda que ainda não foram usados, do mais novo ao mais antigo. A senha nunca sai daqui. */
export async function listTvLinks(partnerId, { page, pageSize }) {
  const [rows, [n]] = await Promise.all([
    q(`SELECT l.id, l.token_enc AS enc, l.phone, l.username, l.created_at AS "createdAt", l.trial_ends_at AS "trialEndsAt", ${OVER} AS over, p.name AS dns, ${CHAT_NAME} AS name
      FROM tv_links l JOIN partner_providers p ON p.id = l.provider_id WHERE l.partner_id = :partnerId AND ${OPEN} ORDER BY l.created_at DESC, l.id LIMIT :limit OFFSET :offset`, { partnerId, limit: pageSize, offset: (page - 1) * pageSize }),
    q(`SELECT count(*)::int AS total, count(*) FILTER (WHERE ${OVER})::int AS over FROM tv_links l WHERE l.partner_id = :partnerId AND ${OPEN}`, { partnerId }),
  ]);
  return { data: rows.map(({ enc, over, ...r }) => {
    let url = null; if (!over) try { url = urlOf(decryptSecret(enc)); } catch { /* chave trocada: só dá para apagar */ }
    return { ...r, url, status: over ? "over" : "waiting" };
  }), meta: { ...metaOf(page, pageSize, n.total), over: n.over, waiting: n.total - n.over } };
}
/** Apaga links não usados: um (`id`) ou todos os que já acabaram. As TVs e os clientes não mudam. */
export async function removeTvLinks(partnerId, { id = null }, actor) {
  const rows = await q(`DELETE FROM tv_links l WHERE l.partner_id = :partnerId AND ${OPEN} AND ${id ? "l.id = :id" : OVER} RETURNING l.id`, { partnerId, id });
  if (id && !rows.length) throw new AppError(404, "NOT_FOUND", "Este link já foi usado ou apagado.");
  await audit({ actor, action: id ? "tv_link.remove" : "tv_link.clean", entityType: "tv_link", entityId: id, metadata: { deleted: rows.length } });
  return { deleted: rows.length };
}

/* ------------------------------------------------------------------ lixeira do admin: links já usados, de todas as revendas */

export async function listUsedLinks({ q: search = "", page, pageSize }) {
  const where = `l.mac IS NOT NULL${search ? ` AND (p.name ILIKE :like OR l.username ILIKE :like OR l.mac ILIKE :like OR l.phone ILIKE :like OR ${CHAT_NAME} ILIKE :like)` : ""}`;
  const r = { like: `%${search.replace(/[%_\\]/g, "")}%`, limit: pageSize, offset: (page - 1) * pageSize };
  const [rows, [n]] = await Promise.all([
    q(`SELECT l.id, p.name AS partner, d.name AS dns, l.phone, ${CHAT_NAME} AS name, l.username, l.mac, l.activations, l.used_at AS "usedAt", l.created_at AS "createdAt"
      FROM tv_links l JOIN partners p ON p.id = l.partner_id JOIN partner_providers d ON d.id = l.provider_id WHERE ${where} ORDER BY l.used_at DESC, l.id LIMIT :limit OFFSET :offset`, r),
    q(`SELECT count(*)::int AS total FROM tv_links l JOIN partners p ON p.id = l.partner_id WHERE ${where}`, r),
  ]);
  return { data: rows, meta: metaOf(page, pageSize, n.total) };
}
/** Exclusão definitiva na lixeira: um link usado ou todos. As TVs continuam com os canais. */
export async function purgeUsedLinks({ id = null }, actor) {
  const rows = await q(`DELETE FROM tv_links WHERE mac IS NOT NULL ${id ? "AND id = :id" : ""} RETURNING id`, { id });
  if (id && !rows.length) throw new AppError(404, "NOT_FOUND", "Este link já foi apagado.");
  await audit({ actor, action: id ? "tv_link.purge" : "tv_link.empty_trash", entityType: "tv_link", entityId: id, metadata: { deleted: rows.length } });
  return { deleted: rows.length };
}

const gone = () => new AppError(404, "LINK_INVALID", "Este link não vale mais. Volte ao WhatsApp e mande 2 para receber outro.");
async function load(token) {
  if (!TOKEN.test(token || "")) throw gone();
  const [l] = await q(`SELECT l.id, l.partner_id AS "partnerId", l.provider_id AS "providerId", l.phone, l.jid, l.username, l.credentials_enc AS enc, l.trial_ends_at AS "endsAt", l.mac, l.activations, p.name AS "partnerName", ${FIX} AS usable
    FROM tv_links l JOIN partners p ON p.id = l.partner_id WHERE l.token_hash = :hash AND l.expires_at > now()`, { hash: sha(token) });
  if (!l) throw gone();
  if (!l.usable) throw new AppError(410, "LINK_USED", "Este link já foi usado. Para trocar de TV, fale com o atendente no WhatsApp.");
  return l;
}
export async function tvLinkInfo(token) { const l = await load(token); return { store: l.partnerName, done: !!l.mac }; }

/** O teste venceu? (quem assinou depois tem a ficha sem a marca de teste) */
async function ended(l) {
  if (!l.endsAt || new Date(l.endsAt) > new Date()) return false;
  if (!l.mac) return true;
  const [c] = await q(`SELECT is_trial AS trial FROM reseller_clients WHERE partner_id = :p AND upper(trim(mac)) = :mac`, { p: l.partnerId, mac: l.mac });
  return !c || c.trial;
}

const running = new Set();
/** Sobe a lista na TV. `pair` é o código do QR da TV; `mac`, o que foi digitado ou lido. */
export async function activateByLink(token, { mac: typed, pair, phone = false }, { ip } = {}) {
  const l = await load(token);
  if (await ended(l)) throw new AppError(409, "TRIAL_ENDED", "O seu teste acabou. Para continuar, volte ao WhatsApp e mande 5.");
  const mac = pair ? normalizeMac((await resolvePairing(pair)).mac) : normalizeMac(typed);
  if (!mac) throw new AppError(422, "INVALID_MAC", "Confira o MAC: são 12 letras e números, como aparece na TV.");
  const device = await Device.findOne({ where: { mac }, attributes: ["id", "lastSeenAt"] });
  const awake = device && (isDeviceConnected(device.id) || (device.lastSeenAt && Date.now() - new Date(device.lastSeenAt).getTime() < (phone ? PHONE_MS : FRESH_MS)));
  if (!awake) throw new AppError(404, "TV_NOT_FOUND", phone ? "Não achei o DeltaTV deste celular. Abra o app até aparecer o QR Code, tire outro print e tente de novo." : "Não achei essa TV ligada. Deixe o DeltaTV aberto na TV, confira o MAC e tente de novo.");
  if (l.mac && l.mac !== mac && l.activations >= MAX_MOVES) throw new AppError(409, "LINK_USED", "Este link já foi usado em várias TVs. Fale com o atendente no WhatsApp.");

  const [here] = await q(`SELECT a.id, a.credentials_enc AS enc, c.phone, c.is_trial AS trial, c.trial_ends_at AS "endsAt" FROM activations a LEFT JOIN reseller_clients c ON c.partner_id = a.partner_id AND upper(trim(c.mac)) = upper(trim(a.mac))
      WHERE a.partner_id = :p AND upper(trim(a.mac)) = :mac AND a.status <> 'revoked' LIMIT 1`, { p: l.partnerId, mac });
  if (here) {
    let user = ""; try { user = JSON.parse(decryptSecret(here.enc)).username; } catch { /* ilegível: conta como de outro */ }
    const mine = String(user).toLowerCase() === l.username.toLowerCase() || (here.phone && last8(here.phone) === last8(l.phone)) || (here.trial && here.endsAt && new Date(here.endsAt) < new Date());
    if (!mine) throw new AppError(409, "TV_IN_USE", "Esta TV já tem uma lista. Confira se o MAC é o da sua TV ou fale com o atendente no WhatsApp.");
  }
  if (running.has(l.id)) throw new AppError(409, "BUSY", "Já estou ativando. Espere alguns segundos.");
  running.add(l.id);
  try {
    const [code] = await q(`SELECT code FROM partner_codes WHERE partner_id = :p AND provider_id = :v AND deleted_at IS NULL AND status = 'active' AND (expires_at IS NULL OR expires_at > now()) ORDER BY created_at DESC LIMIT 1`, { p: l.partnerId, v: l.providerId });
    const actor = { type: "system", id: null, ip, name: "Cliente (link do WhatsApp)", partnerId: l.partnerId };
    let partner;
    try {
      if (!code) throw new AppError(409, "CODE_REQUIRED", "O DNS deste acesso está sem código ativo.");
      partner = await reseller.loadReseller(l.partnerId); reseller.assertReseller(partner);
      await reseller.configureByMac({ partner, actor, mac, input: { mode: "partner", confirm: true, code: code.code, ...JSON.parse(decryptSecret(l.enc)) } });
    } catch (e) {
      const why = e instanceof AppError ? e.message : "erro interno"; if (!(e instanceof AppError)) console.warn("[tv-link]", e.message);
      await alertPartner(l.partnerId, { kind: "whatsapp", severity: "important", title: "Cliente não conseguiu ativar a TV", link: "#/whatsapp", key: `tv-link:${l.id}:${new Date().toISOString().slice(0, 13)}`,
        message: `${formatPhone(l.phone)} tentou pôr os canais na TV ${mac} (usuário ${l.username}) pelo link e não deu: ${why}`.slice(0, 600) });
      throw new AppError(502, "TV_NOT_ACTIVATED", "Não consegui pôr os canais agora. Já avisei o atendente. Tente de novo em 1 minuto.");
    }
    // A TV está esperando com o canal aberto: recebe o aviso e abre a lista na hora.
    broadcastDeviceHint({ topic: "devices", deviceId: device.id });
    broadcastChange({ partnerId: l.partnerId, topic: "devices" });
    await exec(`UPDATE tv_links SET mac = :mac, used_at = now(), activations = activations + CASE WHEN mac IS DISTINCT FROM :mac THEN 1 ELSE 0 END WHERE id = :id`, { id: l.id, mac });
    if (l.mac && l.mac !== mac) await moveFrom(l, mac, partner, actor);
    await onTvActivated({ partnerId: l.partnerId, mac, username: l.username }).catch((e) => console.warn("[tv-link] ficha:", e.message));
    if (l.mac !== mac) void welcome(l, mac, phone);
    return { ok: true, mac, live: isDeviceConnected(device.id) };
  } finally { running.delete(l.id); }
}

/** Uma TV por link: ao mudar de TV, a anterior sai e a ficha vai junto. */
async function moveFrom(l, mac, partner, actor) {
  try {
    const [old] = await q(`SELECT id, credentials_enc AS enc, device_id AS "deviceId" FROM activations WHERE partner_id = :p AND upper(trim(mac)) = :mac AND status <> 'revoked' LIMIT 1`, { p: l.partnerId, mac: l.mac });
    if (!old || JSON.parse(decryptSecret(old.enc)).username.toLowerCase() !== l.username.toLowerCase()) return;
    const [card] = await q(`SELECT id FROM reseller_clients WHERE partner_id = :p AND upper(trim(mac)) = :mac`, { p: l.partnerId, mac: l.mac });
    const [taken] = await q(`SELECT id FROM reseller_clients WHERE partner_id = :p AND upper(trim(mac)) = :mac`, { p: l.partnerId, mac });
    if (card && !taken) await clientSvc.updateClient({ partnerId: l.partnerId, id: card.id, actor, input: { mac } });
    await reseller.removeListByMac({ partner, actor, mac: l.mac, activationId: old.id, reason: "O cliente passou a lista para outra TV pelo link" });
    broadcastDeviceHint({ topic: "session", activationId: old.id });
  } catch (e) { console.warn("[tv-link] TV anterior:", e.message); }
}

/** Confirma no WhatsApp do cliente e avisa a revenda. */
async function welcome(l, mac, phone) {
  try {
    // Acabou o passo a passo: agora "5" é assinar, e não o quinto aparelho da lista.
    await exec(`UPDATE whatsapp_chats SET flow = NULL, flow_data = NULL, flow_at = NULL WHERE jid = :jid AND flow = 'tv_system' AND bot_id IN (SELECT id FROM whatsapp_bots WHERE partner_id = :p)`, { jid: l.jid, p: l.partnerId });
    const [b] = await q(`SELECT instance_name AS "instanceName", settings, status FROM whatsapp_bots WHERE partner_id = :p`, { p: l.partnerId });
    const pays = b?.settings?.renew?.enabled && l.endsAt;
    if (b && l.jid) await say(b, l.jid, `✅ *Prontinho!* ${phone ? "Abra o app *DeltaTV* de novo: os canais já estão lá." : `Os canais já estão na sua TV (final ${mac.slice(-5)}).`} Bom divertimento! 🍿${pays ? "\n\n💳 Gostou? Para assinar e continuar com o mesmo acesso, digite *5*." : ""}`);
    await alertPartner(l.partnerId, { kind: "whatsapp", severity: "info", title: "Cliente ativou a TV sozinho", link: "#/clientes", message: `${formatPhone(l.phone)} pôs os canais na TV ${mac} pelo link do WhatsApp. Usuário ${l.username}.` });
  } catch (e) { console.warn("[tv-link] aviso:", e.message); }
}
