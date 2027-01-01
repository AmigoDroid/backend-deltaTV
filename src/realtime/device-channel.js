/**
 * DeltaTV: canal de controle/telemetria dos aparelhos.
 * Roku 16+: WebSocket TLS (roWebSocket).
 * Roku legado: consulta HTTPS com resposta imediata.
 * A transmissão de mídia NÃO passa por aqui.
 */
import { WebSocket, WebSocketServer } from 'ws';
import { noteAppVersion } from '../modules/store/app-update.service.js';
import { Op, QueryTypes } from 'sequelize';
import { Activation, DeviceSession, sequelize } from '../db/models/index.js';
import { verifyJwt } from '../shared/crypto.js';
import { observe, ipFamily } from '../modules/connection-audit/service.js';
import { telemetrySchema } from '../modules/connection-audit/routes.js';
import { touchDevice, markDisconnected } from '../modules/devices/presence.js';
import { env } from '../config/env.js';
import { publishDeviceChange } from './change-bus.js';
import { deviceOnline, livePlayback } from './live-snapshot.js';
import { isIP as checkIp } from 'node:net';
import { claimRemoteCommandsForDevice, acknowledgeRemoteCommand } from './remote-control.service.js';
import { Device } from '../db/models/index.js';
import { normalizeDeviceAction, validDeviceAction, syncDeviceLists, executeDeviceAction } from './device-actions.service.js';
import { parseVirtualInstallationId, sameInstallation } from '../modules/devices/device-identity.js';

// Cabeçalho de IP somente é confiável quando a conexão vem do Nginx local.
function clientIp(req) {
  const remote = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (remote === '127.0.0.1' || remote === '::1') {
    const ip = String(req.headers['x-real-ip'] || '').trim();
    if (checkIp(ip)) return ip;
  }
  return checkIp(remote) ? remote : null;
}
const MAX_PEERS = Math.min(10000, Math.max(100, Number(process.env.DEVICE_WS_MAX_PEERS) || 5000));
// TVs que já abriram a conexão e ainda não foram reconhecidas. Passou disso, a próxima recebe 503 e tenta de novo.
const MAX_PENDING = Math.min(10000, Math.max(50, Number(process.env.DEVICE_WS_MAX_PENDING) || 3000));
const AUTH_MESSAGE_MS = 7000; // para a TV mandar a identificação
const AUTH_WAIT_MS = 20000;   // para o servidor responder; conta só depois de a identificação chegar
const WL_SLOTS = 50;          // apps white-label reconhecidos por vez (os outros canais são reconhecidos em grupo)
const RECHECK_MS = 30000;
const peers = new Set();
const recent = [];
// Só metadados e RTT; não armazenar tokens, URL completa ou payload de mídia.
const deviceLinks = new Map();
const MAX_LINKS = 10000;
export function noteDeviceTransport(activationId, transport, build = '') {
  if (!activationId) return;
  const key = String(activationId);
  const current = deviceLinks.get(key) || { latencyMs: null, minMs: null, maxMs: null, samples: 0 };
  if (deviceLinks.size >= MAX_LINKS && !deviceLinks.has(key)) deviceLinks.delete(deviceLinks.keys().next().value);
  const actual = transport === 'https-legacy' && current.transport === 'wss' && Date.now() - (current.seenAt || 0) < 90000 ? 'wss' : transport;
  deviceLinks.set(key, { ...current, transport: actual, build: String(build || current.build || '').slice(0, 16), seenAt: Date.now() });
}
export function noteDeviceLatency(activationId, ms) {
  if (!Number.isFinite(ms) || ms < 0 || ms > 30000 || !activationId) return;
  const key = String(activationId);
  const current = deviceLinks.get(key) || {};
  const value = Math.round(ms);
  deviceLinks.set(key, { ...current, latencyMs: value, minMs: Math.min(current.minMs ?? value, value),
    maxMs: Math.max(current.maxMs ?? value, value), samples: Math.min(1000000, (current.samples || 0) + 1),
    latencyAt: Date.now() });
}
export function transportForActivation(activationId) {
  const item = deviceLinks.get(String(activationId));
  if (!item) return { transport: 'unknown', connected: false, latencyMs: null, supported: false };
  const online = Date.now() - item.seenAt < (item.transport === 'wss' ? 100000 : 95000);
  return { transport: online ? item.transport : 'offline', connected: online,
    build: item.build || null, supported: Number(item.build || 0) >= 48,
    latencyMs: item.latencyAt && Date.now() - item.latencyAt < 300000 ? item.latencyMs : null,
    minMs: item.minMs ?? null, maxMs: item.maxMs ?? null, samples: item.samples || 0,
    lastSeenAt: new Date(item.seenAt).toISOString(), latencyMeasuredAt: item.latencyAt ? new Date(item.latencyAt).toISOString() : null,
    latencyMethod: item.transport === 'wss' ? 'WSS aplicação (RTT)' : 'HTTPS cliente (RTT)' };
}
// Sequencia inicia em epoch (segundos). Antes iniciava em 0: apos cada reinicio/deploy o contador voltava a 0, TODA TV em
// long-poll tinha since > sequence, recebia 'reconnect' ao mesmo tempo e consultava o servidor em massa (autoataque).
// Epoch em segundos cabe em inteiro de 32 bits do BrightScript ate 2038.
let sequence = Math.floor(Date.now() / 1000);
let rechecking = false;
let pendingAuth = 0;
/**
 * Junta consultas iguais que chegam ao mesmo tempo: mil TVs entrando juntas viram poucas consultas de até 200, e não milhares na fila do
 * banco, disputando com os painéis. A primeira sai na hora; o que chega enquanto ela roda vai no próximo grupo.
 * `load(chaves)` devolve um Map; chave ausente vale null.
 */
function grouped(load, { size = 200, parallel = 2 } = {}) {
  const waiting = []; let running = 0;
  const drain = async () => {
    if (running >= parallel) return;
    running++;
    try {
      while (waiting.length) {
        const part = waiting.splice(0, size);
        try { const found = await load([...new Set(part.map(x => x.key))]); for (const x of part) x.resolve(found.get(x.key) ?? null); }
        catch (e) { for (const x of part) x.reject(e); }
      }
    } finally { running--; }
  };
  return key => new Promise((resolve, reject) => { waiting.push({ key, resolve, reject }); void drain(); });
}
const byId = rows => new Map(rows.map(x => [String(x.id), x]));
const sessionById = grouped(async ids => byId(await DeviceSession.findAll({ where: { id: { [Op.in]: ids } }, attributes: ['id', 'activationId', 'revokedAt', 'expiresAt'], raw: true })));
const activationById = grouped(async ids => byId(await Activation.findAll({ where: { id: { [Op.in]: ids } }, attributes: ['id', 'deviceId', 'partnerId', 'partnerCodeId'], raw: true })));
/** TV pelo MAC, já com o escopo (listas, parceiros e códigos dela). */
const deviceByMac = grouped(async macs => {
  const rows = await Device.findAll({ where: { mac: { [Op.in]: macs } }, attributes: ['id', 'mac', 'platform', 'appId', 'clientAppId', 'lastInstallationId'] });
  const scopes = rows.length ? await loadDeviceScopes(rows.map(d => d.id)) : new Map();
  return new Map(rows.map(device => [String(device.mac).trim().toUpperCase(), { device, scope: scopes.get(String(device.id)) }]));
});
let wlRunning = 0;
const wlQueue = [];
/** Vez de um app white-label, por ordem de chegada. Devolve a função que libera a vaga. */
async function wlSlot() {
  if (wlRunning >= WL_SLOTS) await new Promise(resolve => wlQueue.push(resolve)); // quem sai passa a vaga adiante
  else wlRunning++;
  return () => { const next = wlQueue.shift(); if (next) next(); else wlRunning--; };
}

function safeSend(ws, payload) {
  if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 262144) return false;
  ws.send(JSON.stringify(payload));
  return true;
}
function isRelevant(hint, activationId, partnerId, codeId, deviceId = null) {
  // Aviso dirigido a UMA TV (pelo aparelho): vale para qualquer conexão dela, com ou sem lista.
  if (hint.deviceId) return !!deviceId && String(hint.deviceId) === String(deviceId);
  if (hint.codeId && String(hint.codeId) !== String(codeId)) return false;
  if (hint.activationId && String(hint.activationId) !== String(activationId)) return false;
  if (hint.partnerId && String(hint.partnerId) !== String(partnerId)) return false;
  return true;
}
// Apps white-label (peer somente-avisos): módulo carregado sob demanda, só quando um app desses conecta.
// Tópicos aceitos por esses peers: apenas avisos de DNS e reconexão. Nunca comandos, listas ou telemetria.
const WL_HINT_TOPICS = new Set(['dns-failover', 'dns-emergency', 'dns-emergency-end', 'reconnect']);
const whiteLabelChannel = () => import('./white-label-channel.js');
const isWhiteLabelPeer = peer => peer?.kind === 'wl';
const isDevicePeer = peer => peer?.kind === 'dev';
// Conexão por MAC = canal ÚNICO da TV: recebe os avisos de TODAS as listas do aparelho (e os globais), sem depender de sessão.
// O escopo (listas/parceiros/códigos do aparelho) é recarregado ao conectar, em avisos do aparelho e a cada conferência periódica.
const emptyScope = () => ({ activationIds: new Set(), partnerIds: new Set(), codeIds: new Set() });
async function loadDeviceScopes(deviceIds) {
  const out = new Map(deviceIds.map(id => [String(id), emptyScope()]));
  for (let i = 0; i < deviceIds.length; i += 400) {
    // Dono da lista = parceiro da ativação OU revendedor dono da licença (o painel anuncia mudanças com o id de quem alterou).
    const rows = await sequelize.query(`SELECT a.id, a.device_id AS "deviceId", a.partner_id AS "partnerId", a.partner_code_id AS "codeId",
        COALESCE(g.owner_partner_id, l.owner_partner_id) AS "ownerId"
      FROM activations a
      LEFT JOIN licenses g ON g.id=a.granted_license_id
      LEFT JOIN licenses l ON l.id=a.license_id
      WHERE a.device_id IN (:ids) AND a.status <> 'revoked'`, { replacements: { ids: deviceIds.slice(i, i + 400) }, type: QueryTypes.SELECT });
    for (const r of rows) {
      const sc = out.get(String(r.deviceId)); if (!sc) continue;
      sc.activationIds.add(String(r.id));
      if (r.partnerId) sc.partnerIds.add(String(r.partnerId));
      if (r.ownerId) sc.partnerIds.add(String(r.ownerId));
      if (r.codeId) sc.codeIds.add(String(r.codeId));
    }
  }
  // Quem pode agir sobre a TV inclui os mestres acima do revendedor (o aviso sai com o id de quem alterou).
  try {
    const all = [...new Set([...out.values()].flatMap(sc => [...sc.partnerIds]))];
    if (all.length) {
      const up = new Map();
      for (let i = 0; i < all.length; i += 400) {
        const rows = await sequelize.query(`WITH RECURSIVE chain(start_id, id, parent_id, depth) AS (
            SELECT id, id, parent_partner_id, 0 FROM partners WHERE id IN (:ids)
            UNION ALL SELECT c.start_id, p.id, p.parent_partner_id, c.depth+1 FROM partners p JOIN chain c ON p.id=c.parent_id WHERE c.depth < 6)
          SELECT start_id AS "startId", id FROM chain`, { replacements: { ids: all.slice(i, i + 400) }, type: QueryTypes.SELECT });
        for (const r of rows) { if (!up.has(String(r.startId))) up.set(String(r.startId), new Set()); up.get(String(r.startId)).add(String(r.id)); }
      }
      for (const sc of out.values()) for (const id of [...sc.partnerIds]) for (const a of up.get(id) || []) sc.partnerIds.add(a);
    }
  } catch (e) { console.warn('[device-ws] ancestors:', e.message); }
  return out;
}
// Listas que saíram do escopo continuam relevantes por 3 min: o aviso "session" da remoção chega depois do banco mudar.
function mergeScope(peer, fresh) {
  const now = Date.now();
  const retired = peer.retired || (peer.retired = new Map());
  for (const id of peer.scope?.activationIds || []) if (!fresh.activationIds.has(id) && !retired.has(id)) retired.set(id, now);
  for (const [id, at] of retired) if (fresh.activationIds.has(id) || now - at > 180000) retired.delete(id);
  for (const id of retired.keys()) fresh.activationIds.add(id);
  peer.scope = fresh;
}
async function refreshPeerScope(peer) {
  try {
    const sc = (await loadDeviceScopes([peer.deviceId])).get(String(peer.deviceId));
    if (sc) mergeScope(peer, sc);
  } catch (e) { console.warn('[device-ws] scope:', e.message); }
}
function isRelevantForDevicePeer(hint, peer) {
  if (hint.deviceId) return String(hint.deviceId) === String(peer.deviceId);
  const sc = peer.scope || emptyScope();
  if (hint.activationId && !sc.activationIds.has(String(hint.activationId))) return false;
  if (hint.partnerId && !sc.partnerIds.has(String(hint.partnerId))) return false;
  if (hint.codeId && !sc.codeIds.has(String(hint.codeId))) return false;
  return true;
}
const touchDevicePeerTransport = peer => { for (const id of peer.scope?.activationIds || []) noteDeviceTransport(id, 'wss', peer.build); };
function hintPacket(hint) {
  return { type: hint.topic === 'remote-command' ? 'command-ready' : 'check-status',
    topic: hint.topic, scope: hint.priority === 'targeted' ? 'targeted' : 'global',
    ...(hint.topic === 'dns-failover' && hint.providerId ? { providerId: hint.providerId } : {}),
    ...(['dns-emergency','dns-device'].includes(hint.topic) ? { message: hint.message ?? '', expiresAt: hint.expiresAt ?? '' } : {}) };
}
function readHints(since, aid, partnerId, codeId, deviceId = null) {
  const from = Number.isSafeInteger(since) && since >= 0 ? since : 0;
  if (recent.length && from > 0 && from < recent[0].seq - 1) return [{ type: 'check-status', topic: 'reconnect', scope: 'global' }];
  if (from > sequence) return [{ type: 'check-status', topic: 'reconnect', scope: 'global' }];
  return recent.filter(x => x.seq > from && isRelevant(x, aid, partnerId, codeId, deviceId) && (!x.expiresAt || Date.parse(x.expiresAt) > Date.now())).map(hintPacket);
}

// Avisos SEM destinatario especifico (global ou por parceiro) iguais em sequencia sao fundidos numa janela curta.
// O app espera no minimo 3 s antes de consultar (jitter), entao um segundo aviso dentro da janela nao perde nada.
const COALESCE_MS = 2500;
const lastBroadcast = new Map();
function coalesced(hint) {
  if (hint.activationId || hint.deviceId || hint.topic === 'remote-command') return false;
  const key = [hint.topic, hint.partnerId, hint.codeId, hint.providerId].join('|');
  const now = Date.now();
  if (lastBroadcast.size > 500) for (const [k, t] of lastBroadcast) if (now - t > COALESCE_MS) lastBroadcast.delete(k);
  if (now - (lastBroadcast.get(key) || 0) < COALESCE_MS) return true;
  lastBroadcast.set(key, now);
  return false;
}

export function broadcastDeviceHint({ topic = 'devices', activationId = null, deviceId = null, partnerId = null, providerId = null, codeId = null, message = null, expiresAt = null, priority = null } = {}, propagate = true) {
  // The notification is a hint, never an authorization or a copy of a list.
  const topicKey = String(topic).slice(0, 32);
  // deviceId entra na conta: aviso dirigido a UMA TV (pelo MAC) nunca é descartado como "repetido".
  if (coalesced({ topic: topicKey, activationId, deviceId, partnerId, codeId, providerId })) return;
  sequence++;
  const hint = { seq: sequence, topic: String(topic).slice(0, 32), activationId, deviceId, partnerId,
    providerId: topic === 'dns-failover' ? providerId : null,
    codeId: ['dns-emergency','dns-emergency-end'].includes(topic) ? codeId : null,
    message: ['dns-emergency','dns-device'].includes(topic) ? String(message || '').slice(0,300) : null,
    expiresAt: ['dns-emergency','dns-device'].includes(topic) ? expiresAt : null,
    priority: priority || (activationId || deviceId ? 'targeted' : 'global') };
  recent.push(hint);
  if (recent.length > 256) recent.shift();
  for (const peer of peers) {
    if (isDevicePeer(peer)) {
      if (!isRelevantForDevicePeer(hint, peer)) continue;
      if (hint.topic === 'remote-command') { void deliverCommands(peer); continue; }
      const send = () => safeSend(peer.ws, hintPacket(hint));
      // Lista nova/removida do aparelho: atualiza o escopo ANTES de avisar, para os avisos seguintes já valerem.
      if (hint.deviceId && ['devices', 'session', 'activations'].includes(hint.topic) || hint.topic === 'session' || hint.topic === 'activations') refreshPeerScope(peer).finally(send);
      else send();
      continue;
    }
    if (!isRelevant(hint, peer.activationId, peer.partnerId, peer.codeId, peer.deviceId)) continue;
    if (isWhiteLabelPeer(peer)) { if (WL_HINT_TOPICS.has(hint.topic)) safeSend(peer.ws, hintPacket(hint)); continue; }
    if (hint.topic === 'remote-command' && Number(peer.build) >= 66) void deliverCommands(peer);
    else safeSend(peer.ws, hintPacket(hint));
  }
  if (propagate) publishDeviceChange(hint);
  // Sessão revogada (lista removida/bloqueada): derruba AGORA a conexão da lista, sem esperar a conferência periódica.
  // A TV cai para o canal por MAC e já recebe o aviso de "session" para limpar a lista localmente.
  if (topicKey === 'session' && activationId) void kickRevokedSessions(activationId);
}

async function kickRevokedSessions(activationId) {
  try {
    const targets = [...peers].filter(p => !isDevicePeer(p) && !isWhiteLabelPeer(p) && String(p.activationId) === String(activationId));
    if (!targets.length) return;
    const rows = await DeviceSession.findAll({
      where: { id: { [Op.in]: targets.map(p => p.sessionId) }, revokedAt: null, expiresAt: { [Op.gt]: new Date() } },
      attributes: ['id'], raw: true });
    const valid = new Set(rows.map(r => String(r.id)));
    for (const p of targets) if (!valid.has(String(p.sessionId))) {
      setTimeout(() => { try { p.ws.close(1008, 'Session revoked'); } catch { /* já fechado */ } }, 400);
    }
  } catch (e) { console.warn('[device-ws] kick:', e.message); }
}

/** Acorda as TVs conectadas que têm comando novo (envio em massa): escalonado para não sobrecarregar a VPS. */
export function wakeDevices(deviceIds) {
  const set = new Set(deviceIds.map(String)); let n = 0;
  for (const peer of peers) {
    if (isWhiteLabelPeer(peer) || !set.has(String(peer.deviceId))) continue;
    const t = setTimeout(() => { if (peer.ws.readyState === WebSocket.OPEN) void deliverCommands(peer); }, Math.floor(n++ / 20) * 150);
    t.unref?.();
  }
  return n;
}
async function deliverCommands(peer) {
  if (peer.fetchingCommands || peer.ws.readyState !== WebSocket.OPEN) return;
  peer.fetchingCommands = true;
  try {
    const result = isDevicePeer(peer)
      ? { type: 'remote-commands', commands: await claimRemoteCommandsForDevice(peer.deviceId, 'wss') }
      : await executeDeviceAction(peer, {type:'commands-get'});
    if (result.commands?.length) safeSend(peer.ws, result);
  } catch (e) { console.warn('[device-ws] command delivery:', e.message); }
  finally { peer.fetchingCommands = false; }
}

export function currentSequence() { return sequence; }
/*
 * TV ligou/desligou: avisa os painéis das revendas donas das listas dela ("tv-presence"), para o "online" mudar na hora.
 * Agrupado por revenda (no máximo 1 aviso a cada 2 s): mil TVs ligando juntas viram poucos avisos.
 */
const presenceDue = new Map(); let presenceTimer = null;
/** Revendas que veem esta TV no painel: donas de listas dela (ativas ou não) e quem tem o cliente cadastrado pelo MAC. */
async function panelPartnersOf(deviceId) {
  const rows = await sequelize.query(`SELECT DISTINCT a.partner_id AS id FROM activations a WHERE a.device_id = :deviceId AND a.partner_id IS NOT NULL
      UNION SELECT DISTINCT c.partner_id FROM reseller_clients c JOIN devices d ON upper(trim(c.mac)) = d.mac WHERE d.id = :deviceId`,
    { replacements: { deviceId }, type: QueryTypes.SELECT }).catch(() => []);
  return rows.map((r) => r.id).filter(Boolean);
}
function announcePresence(peer) {
  const ids = peer.kind === 'dev' ? [...(peer.scope?.partnerIds || [])] : [peer.partnerId].filter(Boolean);
  // TV sem lista ativa (apagada) continua no painel de quem a cadastrou: avisa essas revendas também
  if (peer.kind === 'dev' && peer.deviceId && !ids.length) {
    void panelPartnersOf(peer.deviceId).then((more) => { if (more.length) { for (const id of more) presenceDue.set(String(id), true); flushPresenceSoon(); } });
  }
  for (const id of ids) presenceDue.set(String(id), true);
  flushPresenceSoon();
}
function flushPresenceSoon() {
  if (presenceTimer || !presenceDue.size) return;
  presenceTimer = setTimeout(async () => {
    presenceTimer = null;
    const list = [...presenceDue.keys()]; presenceDue.clear();
    try { const { broadcastChange } = await import('./socket.js'); for (const partnerId of list) broadcastChange({ partnerId, topic: 'tv-presence' }); }
    catch (e) { console.warn('[device-ws] presença:', e.message); }
  }, 2000);
  presenceTimer.unref?.();
}
/** O aparelho ainda tem outra conexão aberta (outra aba/lista)? Só fica offline quando a última fecha. */
const stillConnected = (deviceId) => [...peers].some((p) => String(p.deviceId) === String(deviceId) && p.ws?.readyState === WebSocket.OPEN);
/** Versão do app informada na conexão ({appVersion: "0.51-tv"}): vai para o aparelho, para os painéis mostrarem. */
function noteVersionFrom(deviceId, msg) {
  const v = msg && (msg.appVersion ?? msg.appversion);
  if (deviceId && typeof v === 'string' && v) void noteAppVersion({ deviceId, version: v }).catch(() => {});
}
/** Aparelho (id do banco) com canal WebSocket aberto agora (pelo MAC ou pela sessão). */
export function isDeviceConnected(deviceId) {
  if (!deviceId) return false;
  for (const p of peers) if (String(p.deviceId) === String(deviceId) && p.ws?.readyState === WebSocket.OPEN) return true;
  return false;
}
export function currentDeviceChannelStats() { return { websocket: peers.size, waitingPolls: 0, sequence }; }

/** Checa a sessão real no banco; o token de auditoria isoladamente não autoriza comandos. */
export async function authorizeDevice(token) {
  const claims = verifyJwt(token, 'telemetry');
  if (!claims.sid || !claims.aid) throw new Error('Invalid claims');
  const session = await sessionById(String(claims.sid));
  if (!session || session.revokedAt || String(session.activationId) !== String(claims.aid) || new Date(session.expiresAt) <= new Date()) throw new Error('Revoked');
  const activation = await activationById(String(claims.aid));
  if (!activation?.deviceId) throw new Error('Invalid activation');
  return { sessionId: session.id, activationId: activation.id, deviceId: activation.deviceId, partnerId: activation.partnerId, codeId: activation.partnerCodeId, tokenExp: claims.exp * 1000 };
}

// Cache curto de autenticação: a revogação vale em até 20 s,
// o WSS ja revalida sessoes a cada 30 s de qualquer forma.
const AUTH_TTL_MS = 20000;
const authCache = new Map();
export async function authorizeDeviceCached(token) {
  const now = Date.now();
  const hit = authCache.get(token);
  if (hit && hit.until > now && hit.auth.tokenExp > now) return hit.auth;
  const auth = await authorizeDevice(token);
  if (authCache.size >= 20000) {
    for (const [k, v] of authCache) if (v.until <= now) authCache.delete(k);
    if (authCache.size >= 20000) authCache.clear();
  }
  authCache.set(token, { auth, until: now + AUTH_TTL_MS });
  return auth;
}

export function observeSocketEvent(peer, packet, ip) {
  const validated = telemetrySchema.safeParse(packet?.payload);
  if (!validated.success) return false;
  const b = validated.data;
  livePlayback(peer.activationId, b, ip);
  return observe({
    activationId: peer.activationId, sessionId: peer.sessionId,
    source: 'tv', state: b.state, clientFamily: ipFamily(ip),
    origin: b.origin, playbackId: b.playback_id, position: b.position,
    errorCode: b.error_code, build: b.build,
  });
}

/** Serviço WebSocket somente para aparelhos; /ws dos painéis permanece intacto. */
export function createDeviceWebSocketServer() {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8192, perMessageDeflate: false, clientTracking: false });
  wss.on('connection', (ws, req) => {
    pendingAuth++;
    let peer = null;
    let pending = true;
    let authenticating = false;
    let timeout = setTimeout(() => { if (!peer) ws.close(1008, 'Authentication timeout'); }, AUTH_MESSAGE_MS);
    const cleanup = () => {
      clearTimeout(timeout); if (pending) { pendingAuth--; pending = false; }
      if (peer) {
        peers.delete(peer);
        if (peer.deviceId && !isWhiteLabelPeer(peer) && !stillConnected(peer.deviceId)) { markDisconnected(peer.deviceId); announcePresence(peer); }
      }
      peer = null;
    };
    ws.on('message', async (bytes, isBinary) => {
      if (isBinary) { ws.close(1003); return; }
      let msg;
      try { msg = normalizeDeviceAction(JSON.parse(String(bytes))); } catch { ws.close(1008, 'Invalid message'); return; }
      if (!peer) {
        if (authenticating || msg?.type !== 'auth' || typeof msg.token !== 'string' || msg.token.length > 4096) { ws.close(1008, 'Auth required'); return; }
        authenticating = true;
        // A TV já fez a parte dela: a espera na fila do servidor não pode derrubá-la no prazo de identificação.
        clearTimeout(timeout);
        timeout = setTimeout(() => { if (!peer) ws.close(1013, 'Try again later'); }, AUTH_WAIT_MS);
        try {
          if (msg.mode === 'wl') {
            // App white-label: valida o sessionToken do app; peer só recebe avisos de DNS.
            const appKey = typeof (msg.appKey ?? msg.appkey) === 'string' ? String(msg.appKey ?? msg.appkey).slice(0, 64) : null;
            const release = await wlSlot(); let wl;
            try {
              if (ws.readyState !== WebSocket.OPEN) return; // desistiu enquanto esperava: não gasta consulta
              wl = await (await whiteLabelChannel()).authorizeWhiteLabelPeer(msg.token, appKey);
            } finally { release(); }
            if (ws.readyState !== WebSocket.OPEN) return;
            peer = { ...wl, ws, alive: true, lastSeen: Date.now(), build: String(msg.build || '').slice(0, 16) };
            peers.add(peer);
            if (pending) { pendingAuth--; pending = false; }
            clearTimeout(timeout);
            safeSend(ws, { type: 'ready', transport: 'websocket', heartbeatSeconds: 45, sequence });
            safeSend(ws, { type: 'check-status', topic: 'reconnect', scope: 'global' });
            return;
          }
          if (msg.mode === 'device') {
            // Conexão pelo MAC: funciona sem lista, com lista expirada ou cancelada. Só recebe avisos/comandos de aparelho.
            const { device: dev, scope } = await authorizeDeviceByMac(msg);
            if (ws.readyState !== WebSocket.OPEN) return;
            peer = { kind: 'dev', deviceId: dev.id, activationId: null, partnerId: null, codeId: null, tokenExp: Infinity, sessionId: null, scope,
              ws, alive: true, lastSeen: Date.now(), build: String(msg.build || '').slice(0, 16), lastProbe: Date.now(), pendingProbe: null,
              pendingActions: 0, rateWindowAt: Date.now(), rateCount: 0, fetchingCommands: false };
            peers.add(peer);
            if (pending) { pendingAuth--; pending = false; }
            touchDevice(peer.deviceId);
            touchDevicePeerTransport(peer);
            noteVersionFrom(peer.deviceId, msg);
            announcePresence(peer);
            clearTimeout(timeout);
            safeSend(ws, { type: 'ready', transport: 'websocket', mode: 'device', heartbeatSeconds: 45, sequence });
            void deliverCommands(peer);
            safeSend(ws, { type: 'check-status', topic: 'reconnect', scope: 'global' });
            return;
          }
          const auth = await authorizeDevice(msg.token);
          if (ws.readyState !== WebSocket.OPEN) return;
          peer = { ...auth, ws, alive: true, lastSeen: Date.now(), build: String(msg.build || '').slice(0,16),
            launchId: typeof (msg.launchId ?? msg.launchid) === 'string' && /^[0-9a-f-]{36}$/i.test(msg.launchId ?? msg.launchid) ? (msg.launchId ?? msg.launchid) : null,
            lastProbe: 0, pendingProbe: null, pendingActions: 0, rateWindowAt: Date.now(), rateCount: 0, lastListsSync: 0, fetchingCommands: false };
          deviceOnline(peer.activationId, { ip: clientIp(req), launchId: msg.launchId, model: msg.model, osMajor: msg.osMajor });
          noteDeviceTransport(peer.activationId, 'wss', peer.build);
          peers.add(peer);
          if (pending) { pendingAuth--; pending = false; }
          touchDevice(peer.deviceId);
          noteVersionFrom(peer.deviceId, msg);
          announcePresence(peer);
          clearTimeout(timeout);
          safeSend(ws, { type: 'ready', transport: 'websocket', heartbeatSeconds: 45, sequence });
          if (Number(peer.build) >= 66) void deliverCommands(peer);
          else safeSend(ws, { type: 'command-ready' });
          safeSend(ws, { type: 'check-status', topic: 'reconnect', scope: 'global' });
        } catch { ws.close(1008, 'Unauthorized'); }
        return;
      }
      peer.alive = true; peer.missed = 0; // qualquer quadro recebido prova que a TV está viva (nem todo Roku responde ao ping do protocolo)
      if (Date.now() >= peer.tokenExp) { ws.close(1008, 'Token expired'); return; }
      if (isDevicePeer(peer)) {
        if (msg?.type === 'heartbeat') {
          if (Date.now() - peer.lastSeen > 15000) { peer.lastSeen = Date.now(); touchDevice(peer.deviceId); touchDevicePeerTransport(peer); }
          safeSend(ws, { type: 'heartbeat-ack' });
        } else if (msg?.type === 'ping') safeSend(ws, { type: 'pong' });
        else if (msg?.type === 'latency-reply' || msg?.type === 'expiry-get') { /* sem medição/aviso por MAC */ }
        else if (msg?.type === 'commands-get') void deliverCommands(peer);
        else if (msg?.type === 'action' && msg.action === 'ack' && validDeviceAction(msg)) {
          const now = Date.now();
          if (now - peer.rateWindowAt > 10000) { peer.rateWindowAt = now; peer.rateCount = 0; }
          if (++peer.rateCount > 30) { ws.close(1008, 'Rate limit'); return; }
          try {
            const r = await acknowledgeRemoteCommand({ id: msg.commandId, deviceId: peer.deviceId, status: msg.status, errorCode: msg.errorCode || null, result: msg.result || null });
            safeSend(ws, { type: 'action-result', action: 'ack', commandId: msg.commandId, result: r });
          } catch (e) { safeSend(ws, { type: 'action-error', action: 'ack', commandId: msg.commandId || null, code: String(e.code || 'DENIED') }); }
        } else safeSend(ws, { type: 'action-error', action: String(msg?.action || msg?.type || '').slice(0, 24), code: 'USE_HTTP' }); // nunca derruba o canal por MAC
        return;
      }
      if (isWhiteLabelPeer(peer)) {
        // Somente-avisos: nada de presença, telemetria, ações ou listas.
        if (msg?.type === 'heartbeat') safeSend(ws, { type: 'heartbeat-ack' });
        else if (msg?.type === 'ping') safeSend(ws, { type: 'pong' });
        else ws.close(1008, 'Unsupported action');
        return;
      }
      if (msg?.type === 'heartbeat') {
        // A sessão permanece online mesmo na Home, sem qualquer vídeo tocando.
        deviceOnline(peer.activationId, { ip: clientIp(req) });
        if (Date.now() - peer.lastSeen > 15000) { peer.lastSeen = Date.now(); touchDevice(peer.deviceId); noteDeviceTransport(peer.activationId, 'wss', peer.build); }
        safeSend(ws, { type: 'heartbeat-ack' });
      } else if (msg?.type === 'telemetry') {
        if (!observeSocketEvent(peer, msg, clientIp(req))) safeSend(ws, { type: 'telemetry-rejected' });
      } else if (msg?.type === 'latency-reply') {
        if (peer.pendingProbe && msg.nonce === peer.pendingProbe.nonce && Date.now() - peer.pendingProbe.sentAt < 30000) {
          noteDeviceLatency(peer.activationId, Date.now() - peer.pendingProbe.sentAt);
          peer.pendingProbe = null;
        }
      } else if (validDeviceAction(msg)) {
        const actor = peer; // cleanup() zera 'peer' se o socket fechar durante o await
        const now = Date.now();
        if (now - peer.rateWindowAt > 10000) { peer.rateWindowAt = now; peer.rateCount = 0; }
        peer.rateCount++;
        if (peer.rateCount > 30) { ws.close(1008, 'Rate limit'); return; }
        if (peer.pendingActions >= 3) {
          safeSend(ws, {type: 'action-error', action: msg.type === 'action' ? msg.action : msg.type,
            commandId: msg.commandId || null, code: 'BUSY'});
          return;
        }
        if (msg.type === 'lists-sync' && Date.now() - peer.lastListsSync < 3000) {
          safeSend(ws, {type: 'action-error', action: msg.type, code: 'RATE_LIMIT'}); return;
        }
        if (msg.type === 'lists-sync') peer.lastListsSync = Date.now();
        actor.pendingActions++;
        try {
          const result = msg.type === 'lists-sync'
            ? { type: 'lists-sync-result', ...(await syncDeviceLists(actor, msg, clientIp(req))) }
            : await executeDeviceAction(actor, msg);
          if (ws.readyState === WebSocket.OPEN) safeSend(ws, result);
        } catch (e) {
          const status = Number(e?.status || e?.statusCode || 500);
          if (ws.readyState === WebSocket.OPEN) safeSend(ws, {type:'action-error', action: msg.type === 'action' ? msg.action : msg.type,
            commandId: msg.commandId || null, code: status < 500 ? String(e.code || 'DENIED') : 'FAILED' });
        } finally { actor.pendingActions--; }
      } else if (msg?.type !== 'ping') {
        ws.close(1008, 'Unsupported action');
      } else safeSend(ws, { type: 'pong' });
    });
    ws.on('pong', () => {
      if (peer) { peer.alive = true; peer.missed = 0; if (!isWhiteLabelPeer(peer)) deviceOnline(peer.activationId, { ip: clientIp(req) }); }
    });
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });
  const timer = setInterval(async () => {
    // Ping nativo WS para identificar links quebrados sem uma query por aparelho.
    for (const p of [...peers]) {
      // Só derruba depois de ~2 min sem NENHUM quadro (heartbeat da TV a cada 45 s ou pong). Antes: 1 ping sem pong em 30 s = queda.
      if (p.alive) p.missed = 0; else p.missed = (p.missed || 0) + 1;
      if (p.ws.readyState !== WebSocket.OPEN || p.missed >= 4 || Date.now() >= p.tokenExp) { p.ws.terminate(); continue; }
      p.alive = false;
      try {
        p.ws.ping();
        if (!isDevicePeer(p) && Date.now() - p.lastProbe >= 120000) {
          const nonce = String(Date.now()) + ':' + Math.random().toString(36).slice(2, 12);
          p.pendingProbe = { nonce, sentAt: Date.now() };
          p.lastProbe = Date.now();
          safeSend(p.ws, { type: 'latency-probe', nonce });
        }
      } catch { p.ws.terminate(); }
    }
    if (rechecking) return;
    rechecking = true;
    try {
      const open = [...peers].filter(p => p.ws.readyState === WebSocket.OPEN);
      const active = open.filter(p => !isWhiteLabelPeer(p) && !isDevicePeer(p));
      const devPeers = open.filter(isDevicePeer);
      if (devPeers.length) {
        try {
          const scopes = await loadDeviceScopes([...new Set(devPeers.map(p => String(p.deviceId)))]);
          for (const p of devPeers) { const sc = scopes.get(String(p.deviceId)); if (sc) mergeScope(p, sc); }
        } catch (e) { console.warn('[device-ws] scope recheck failed:', e.message); }
      }
      const wlPeers = open.filter(isWhiteLabelPeer);
      if (wlPeers.length) {
        try {
          const verdicts = await (await whiteLabelChannel()).recheckWhiteLabelPeers(wlPeers);
          for (const p of wlPeers) {
            const v = verdicts.get(p);
            if (!v?.ok) { p.ws.close(1008, 'Session revoked'); continue; }
            if (String(v.codeId) !== String(p.codeId)) {
              // O parceiro trocou o código do app: o app busca a rota nova do pool novo.
              p.codeId = v.codeId;
              safeSend(p.ws, { type: 'check-status', topic: 'dns-route', scope: 'targeted' });
            }
          }
        } catch (e) { console.warn('[device-ws] white-label recheck failed:', e.message); }
      }
      const ids = [...new Set(active.map(p => String(p.sessionId)))];
      const allowed = new Set();
      for (let i = 0; i < ids.length; i += 400) {
        const rows = await DeviceSession.findAll({
          where: { id: { [Op.in]: ids.slice(i, i + 400) }, revokedAt: null, expiresAt: { [Op.gt]: new Date() } },
          attributes: ['id'], raw: true,
        });
        for (const s of rows) allowed.add(String(s.id));
      }
      for (const p of active) if (!allowed.has(String(p.sessionId))) p.ws.close(1008, 'Session revoked');
    } catch (e) { console.warn('[device-ws] session recheck failed:', e.message); }
    finally { rechecking = false; }
  }, RECHECK_MS);
  timer.unref();
  return {
    handleUpgrade(req, socket, head) {
      if (peers.size >= MAX_PEERS || pendingAuth >= MAX_PENDING) { socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
      // Roku não envia Origin necessariamente; se houver Origin, aplicar política de browser.
      // App MSX (Samsung/LG): a página vem deste mesmo servidor (x.deltatv.com.br), então a mesma origem é aceita.
      const origin = req.headers.origin;
      const sameHost = (() => { try { return !!origin && new URL(origin).host === String(req.headers.host || ''); } catch { return false; } })();
      if (origin && !sameHost && origin !== env.publicBaseUrl && !env.corsOrigins.includes(origin)) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return; }
      wss.handleUpgrade(req, socket, head, client => wss.emit('connection', client, req));
    },
    stop() {
      clearInterval(timer);
      for (const p of [...peers]) p.ws.close(1001, 'Server shutdown');
      wss.close();
    },
  };
}

// Uma leitura compartilhada por processo recupera quedas após perda do aviso,
// reinício ou mudança de worker no PM2. Só lê medições já feitas pelo monitor.
let downByPartner = new Map(), downUntil = 0, downRead;
async function downProvidersForLegacy(partnerId) {
  if (!partnerId || process.env.PROVIDER_MONITOR_ENABLED !== 'true' ||
      process.env.PROVIDER_SMART_RESOLVER === 'false') return [];
  if (Date.now() >= downUntil && !downRead) {
    downRead = sequelize.query(`SELECT p.partner_id AS "partnerId", p.id
      FROM provider_health h JOIN partner_providers p ON p.id = h.provider_id
      WHERE h.state = 'down' AND p.status = 'active' AND p.deleted_at IS NULL
      ORDER BY p.partner_id, p.id`, {type: QueryTypes.SELECT})
      .then(rows => {
        const grouped = new Map();
        for (const row of rows) {
          if (!grouped.has(row.partnerId)) grouped.set(row.partnerId, []);
          grouped.get(row.partnerId).push(row.id);
        }
        downByPartner = grouped;
        downUntil = Date.now() + 10000;
      })
      .catch(err => {
        // Falha de leitura não impede a entrega dos eventos recentes.
        downByPartner = new Map();
        downUntil = Date.now() + 3000;
        console.warn('[device-poll] saúde das origens', err.message);
      })
      .finally(() => { downRead = null; });
  }
  if (downRead) await downRead;
  return downByPartner.get(partnerId) || [];
}

/** Consulta legada: devolve os avisos já disponíveis nesta requisição. */
// Long-poll dos apps white-label (Roku sem WSS): mesmos avisos, mesma fila em memória, sem presença nem comandos.
const wlReminders = new Map();
async function whiteLabelPoll(req, res) {
  let auth;
  try {
    const header = req.get('authorization') || '';
    if (!header.startsWith('Bearer ')) throw new Error('Auth required');
    const appKey = typeof req.query.appKey === 'string' ? req.query.appKey.slice(0, 64) : null;
    auth = await (await whiteLabelChannel()).authorizeWhiteLabelPeerCached(header.slice(7), appKey);
  } catch { res.status(401).set('Cache-Control', 'no-store').json({ ok: false, code: 'SESSION_REVOKED' }); return; }
  const requested = Number(req.query.since);
  const since = Number.isSafeInteger(requested) && requested >= 0 ? requested : 0;
  res.set('Cache-Control', 'no-store, no-transform').set('X-Accel-Buffering', 'no');
  const pick = () => readHints(since, auth.activationId, auth.partnerId, auth.codeId).filter(h => WL_HINT_TOPICS.has(h.topic));
  let hints = pick();
  if (hints.some(h => h.topic === 'dns-failover')) return res.json({ ok: true, sequence, hints });
  const down = await downProvidersForLegacy(auth.partnerId);
  hints = pick();
  const key = String(auth.wlActivationId);
  const link = wlReminders.get(key) || {};
  if (down.length && !hints.some(h => h.topic === 'dns-failover') && Date.now() >= (link.next || 0)) {
    // Mesmo lembrete do legado: recupera aviso perdido (reinício, outro worker PM2). O app compara o providerId.
    const index = (link.index || 0) % down.length;
    hints.push(hintPacket({ topic: 'dns-failover', providerId: down[index] }));
    if (wlReminders.size >= MAX_LINKS && !wlReminders.has(key)) wlReminders.delete(wlReminders.keys().next().value);
    wlReminders.set(key, { index: index + 1, next: Date.now() + (down.length === 1 ? 20000 : 5000) });
  }
  return res.json({ ok: true, sequence, hints });
}

export async function legacyPoll(req, res) {
  if (req.get('x-client-kind') === 'wl' || req.query?.kind === 'wl') return whiteLabelPoll(req, res);
  let auth;
  try {
    const header = req.get('authorization') || '';
    if (!header.startsWith('Bearer ')) throw new Error('Auth required');
    auth = await authorizeDeviceCached(header.slice(7));
  } catch { res.status(401).set('Cache-Control', 'no-store').json({ ok: false, code: 'SESSION_REVOKED' }); return; }
  touchDevice(auth.deviceId);
  noteDeviceTransport(auth.activationId, 'https-legacy', req.query.build);
  deviceOnline(auth.activationId, { ip: req.ip, launchId: req.query.launchId, model: req.query.model, osMajor: Number(req.query.osMajor) });
  const requested = Number(req.query.since);
  const since = Number.isSafeInteger(requested) && requested >= 0 ? requested : 0;
  res.set('Cache-Control', 'no-store, no-transform').set('X-Accel-Buffering', 'no');
  // Com o aparelho: avisos dirigidos a UMA TV (ex.: "Cobrar na TV") também chegam a quem consulta por HTTPS.
  const available = readHints(since, auth.activationId, auth.partnerId, auth.codeId, auth.deviceId);
  if (available.some(h => h.topic === 'dns-failover')) return res.json({ok:true, sequence, hints:available});
  // Ler o cursor e seus eventos juntos, depois do await, para jamais avançar
  // sobre um comando ou uma queda recebida durante a consulta ao banco.
  const down = await downProvidersForLegacy(auth.partnerId);
  const hints = readHints(since, auth.activationId, auth.partnerId, auth.codeId, auth.deviceId);
  const link = deviceLinks.get(String(auth.activationId));
  if (link && down.length && !hints.some(h => h.topic === 'dns-failover') &&
      Date.now() >= (link.nextDnsReminder || 0)) {
    // O app legado não informa a origem no poll. Ele compara o providerId
    // recebido com o que está usando. Alternar evita perder avisos no SceneGraph.
    const index = (link.dnsReminderIndex || 0) % down.length;
    hints.push(hintPacket({topic:'dns-failover', providerId:down[index]}));
    link.dnsReminderIndex = index + 1;
    link.nextDnsReminder = Date.now() + (down.length === 1 ? 20000 : 5000);
  }
  return res.json({ ok: true, sequence, hints });
}


const MAC_RE = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
/** Autoriza a conexão por MAC. O MAC identifica a TV (mesma confiança do /register); se o servidor já conhece a instalação, ela precisa coincidir. */
async function authorizeDeviceByMac(msg) {
  const mac = String(msg.mac || '').trim().toUpperCase();
  if (!MAC_RE.test(mac)) throw new Error('MAC inválido');
  const found = await deviceByMac(mac);
  if (!found) throw new Error('Aparelho desconhecido');
  const { device } = found;
  const inst = typeof msg.installationId === 'string' ? msg.installationId.slice(0, 100) : '';
  // Vale o MAC (o prefixo roku-/androidtv-/... é só o rótulo do app): a troca de roku- para androidtv- não pode derrubar o aparelho.
  if (device.lastInstallationId && inst && !sameInstallation(device.lastInstallationId, inst)) throw new Error('Instalação diferente');
  // O app informa quem ele é pelo prefixo; aparelhos antigos (registrados como roku-) passam a aparecer com a plataforma certa.
  const parsed = parseVirtualInstallationId(inst);
  if (parsed && parsed.compact === mac.replaceAll(':', '') && !device.clientAppId && device.platform !== parsed.platform) {
    await device.update({ platform: parsed.platform, appId: `delta-tv-${parsed.platform}`, deviceKey: `${parsed.platform}:${mac}`, lastInstallationId: inst });
  } else if (inst && parsed && device.lastInstallationId !== inst && !device.clientAppId) {
    await device.update({ lastInstallationId: inst });
  }
  return found;
}

// Lista nova / lista alterada para um aparelho: a TV (mesmo sem lista) busca na hora, sem esperar o polling.
Activation.addHook('afterSave', (a) => {
  try {
    if (!a?.deviceId || a.status === 'revoked') return;
    if (a.isNewRecord || a.changed?.('status') || a.changed?.('credentialsEnc') || a.changed?.('playlistUrlEnc') || a.changed?.('licenseId') || a.changed?.('grantedLicenseId')) {
      broadcastDeviceHint({ topic: 'devices', deviceId: a.deviceId });
    }
  } catch { /* aviso é opcional */ }
});
