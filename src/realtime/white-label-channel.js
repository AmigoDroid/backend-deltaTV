/**
 * Canal em tempo real para apps WHITE-LABEL: peer SOMENTE-AVISOS.
 * Carregado sob demanda por device-channel.js (import dinâmico), só quando um app white-label se conecta.
 *
 * O peer white-label:
 *  - autentica com o sessionToken do app (JWT "white_label_app"), não com token de telemetria;
 *  - recebe apenas check-status de DNS (dns-failover / dns-emergency / dns-emergency-end) e reconnect;
 *  - NÃO entra em "TVs online", não recebe comandos remotos, não envia telemetria nem lists-sync;
 *  - é revalidado periodicamente (app suspenso/recusado/inadimplente, instalação revogada ou código removido → fechado).
 * O aviso é só uma dica: o app sempre busca a rota nova em POST /player-apps/:appKey/route.
 */
import { Op } from 'sequelize';
import { WhiteLabelApp, WhiteLabelAppActivation, Partner } from '../db/models/index.js';
import { verifyJwt } from '../shared/crypto.js';
import { effectiveAppState } from '../modules/white-label/white-label.rules.js';

export const WL_TOPICS = new Set(['dns-failover', 'dns-emergency', 'dns-emergency-end', 'reconnect']);
const enabled = () => process.env.WL_CODE_DNS_ENABLED === 'true';
const APP_ATTRS = ['id', 'appKey', 'partnerId', 'partnerCodeId', 'status', 'billingExempt', 'paidThrough'];

function peerFrom(app, activationId, exp) {
  return { kind: 'wl', appId: app.id, appKey: app.appKey, wlActivationId: activationId,
    // Identificador próprio: avisos direcionados a ativações legadas (activationId) nunca casam com ele.
    activationId: `wl:${activationId}`, partnerId: app.partnerId, codeId: app.partnerCodeId, sessionId: null,
    tokenExp: exp * 1000 };
}

/** Valida token + estado do app + instalação. Só apps com código vinculado (e flag ligada) precisam do canal. */
export async function authorizeWhiteLabelPeer(token, appKey) {
  if (!enabled()) throw new Error('Disabled');
  const claims = verifyJwt(token, 'white_label_app');
  if (!claims.appId || !claims.activationId || !Number.isFinite(claims.exp)) throw new Error('Invalid claims');
  const app = await WhiteLabelApp.findByPk(claims.appId, { attributes: APP_ATTRS, raw: true });
  if (!app || (appKey && app.appKey !== appKey) || !app.partnerCodeId) throw new Error('Not eligible');
  const partner = app.partnerId ? await Partner.findByPk(app.partnerId, { attributes: ['status'], raw: true }) : null;
  if (effectiveAppState(app, partner?.status) !== 'active') throw new Error('App inactive');
  const activation = await WhiteLabelAppActivation.findOne({ where: { id: claims.activationId, appId: app.id, status: 'active' },
    attributes: ['id'], raw: true });
  if (!activation) throw new Error('Revoked');
  return peerFrom(app, activation.id, claims.exp);
}

// Cache curto para o long-poll (mesma janela do legado: revogação vale em até 20 s).
const AUTH_TTL_MS = 20000;
const cache = new Map();
export async function authorizeWhiteLabelPeerCached(token, appKey) {
  const now = Date.now();
  const key = `${appKey || ''}\0${token}`;
  const hit = cache.get(key);
  if (hit && hit.until > now && hit.auth.tokenExp > now) return hit.auth;
  const auth = await authorizeWhiteLabelPeer(token, appKey);
  if (cache.size >= 20000) {
    for (const [k, v] of cache) if (v.until <= now) cache.delete(k);
    if (cache.size >= 20000) cache.clear();
  }
  cache.set(key, { auth, until: now + AUTH_TTL_MS });
  return auth;
}

/**
 * Revalida em lote os peers white-label abertos. Devolve Map(peer -> {ok, codeId}).
 * Três consultas por rodada, não uma por TV.
 */
export async function recheckWhiteLabelPeers(list) {
  const out = new Map();
  if (!list.length) return out;
  if (!enabled()) { for (const p of list) out.set(p, { ok: false }); return out; }
  const appIds = [...new Set(list.map(p => p.appId))];
  const activationIds = [...new Set(list.map(p => p.wlActivationId))];
  const apps = new Map((await WhiteLabelApp.findAll({ where: { id: { [Op.in]: appIds } }, attributes: APP_ATTRS, raw: true }))
    .map(a => [a.id, a]));
  const partnerIds = [...new Set([...apps.values()].map(a => a.partnerId).filter(Boolean))];
  const partners = new Map((partnerIds.length ? await Partner.findAll({ where: { id: { [Op.in]: partnerIds } }, attributes: ['id', 'status'], raw: true }) : [])
    .map(p => [p.id, p.status]));
  const alive = new Set();
  for (let i = 0; i < activationIds.length; i += 400) {
    const rows = await WhiteLabelAppActivation.findAll({ where: { id: { [Op.in]: activationIds.slice(i, i + 400) }, status: 'active' },
      attributes: ['id'], raw: true });
    for (const r of rows) alive.add(String(r.id));
  }
  for (const p of list) {
    const app = apps.get(p.appId);
    const ok = Boolean(app && app.partnerCodeId && app.partnerId === p.partnerId && alive.has(String(p.wlActivationId)) &&
      effectiveAppState(app, partners.get(app.partnerId)) === 'active');
    out.set(p, { ok, codeId: app?.partnerCodeId ?? null });
  }
  return out;
}
