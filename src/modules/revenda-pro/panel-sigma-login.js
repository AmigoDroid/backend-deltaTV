/*
 * Sigma por usuário e senha: entra pela tela de login num Chromium (panel-sigma-browser.js) e segue pelas mesmas rotas da tela do painel,
 * com a sessão da própria revenda. Responde no mesmo formato da API de Revenda, para o panel-sigma.js não precisar saber por onde está falando.
 *
 * Se o painel pedir para a pessoa resolver um captcha ou um código em duas etapas, paramos e a tela oferece o token: o DeltaTV não
 * resolve nem contorna essa verificação.
 *
 * A sessão fica só na memória deste processo por PANEL_SESSION_MINUTES minutos (padrão 30) e é encerrada depois. Um login recusado não é
 * repetido por 5 minutos com os mesmos dados, para tarefas automáticas não bloquearem a conta da revenda.
 */
import { createHash } from "node:crypto";
import { AppError } from "../../shared/errors.js";
import { sleep } from "./panel-renew.util.js";
import { browserLogin, captchaError } from "./panel-sigma-browser.js";
import { trace } from "./panel-trace.js";
import { mask, request } from "./trial-generator.service.js";

const test = () => process.env.NODE_ENV === "test";
const keepMs = () => Math.min(Math.max(Number(process.env.PANEL_SESSION_MINUTES || 30) || 1, 1), 240) * 60_000;
const COOL = 300_000;
const keyOf = (cfg) => createHash("sha256").update(JSON.stringify([new URL(cfg.url).origin, cfg.userId, cfg.apiKey])).digest("hex");
const sessions = new Map(); // chave do acesso → { token, dns, entering, timer }
const refused = new Map(); // chave do acesso → { at, error }

async function send(cfg, method, path, { query = {}, body = null, token = "" } = {}) {
  const u = new URL(`${new URL(cfg.url).origin}/api${path}`);
  for (const [k, v] of Object.entries(query)) u.searchParams.set(k, String(v));
  const res = await request({ method, url: u.href, maxBody: 12 * 1024 * 1024, body: body ? JSON.stringify(body) : null,
    headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) } }, 0);
  return parse(res, [cfg.apiKey, token]);
}
function parse(res, secrets) {
  let json = null; try { json = JSON.parse(res.text); } catch { /* página */ }
  if (!json || typeof json !== "object") json = null;
  const said = mask(String(Object.values(json?.errors || {}).flat()[0] || json?.message || ""), secrets.filter(Boolean)).slice(0, 200);
  return { ok: res.status >= 200 && res.status < 300, status: res.status, json, said, text: res.text || "", wait: Number(res.headers?.["retry-after"]) || 0 };
}

/** Por que o painel não deixou entrar. */
function whyNot(r) {
  const all = r.json ? JSON.stringify(r.json) : r.text;
  if (/cap[-_]token|captcha|turnstile|not a robot|n[ãa]o (é|sou) um rob[ôo]/i.test(all)) return captchaError();
  if (r.json && /two.?factor|2fa|duas etapas|dois fatores/i.test(all)) return new AppError(422, "PANEL_TWO_FACTOR", "A sua conta no Sigma pede um código em duas etapas, então não dá para ligar só com usuário e senha.");
  if (r.status === 429) return new AppError(503, "PANEL_BUSY", "O Sigma pediu para esperar: foram muitas tentativas de entrar. Tente de novo em alguns minutos.");
  if (r.json && [400, 401, 403, 422].includes(r.status)) return new AppError(422, "RENEW_LOGIN", "O Sigma não aceitou o usuário e a senha. Confira e digite de novo.");
  if (!r.json && [403, 503].includes(r.status)) return new AppError(502, "RENEW_PANEL_ANSWER", `O Sigma bloqueou o servidor DeltaTV (HTTP ${r.status}). Fale com o dono do painel ou use o token.`);
  return new AppError(422, "PANEL_INCOMPATIBLE", `Este endereço não respondeu como um painel Sigma (HTTP ${r.status}). Confira se é o mesmo que você usa para entrar.`);
}
async function login(cfg) {
  const key = keyOf(cfg); const last = refused.get(key);
  if (last && last.at > Date.now() - COOL) throw last.error;
  const refuse = (error, status) => { if (refused.size > 500) refused.clear(); if (status < 500) refused.set(key, { at: Date.now(), error }); return error; };
  const who = { username: cfg.userId, password: cfg.apiKey };
  let r; try { r = parse(await trace({ method: "POST", url: `${new URL(cfg.url).origin}/api/auth/login`, body: JSON.stringify(who) }, browserLogin({ url: cfg.url, ...who })), [cfg.apiKey]); }
  catch (e) { throw refuse(e, e.status || 500); }
  const token = r.ok ? r.json?.token || r.json?.data?.token : "";
  if (typeof token === "string" && token) { refused.delete(key); return { token, dns: (r.json.servers_dns || r.json.data?.servers_dns) ?? {} }; } // o DNS próprio de cada servidor só vem aqui
  throw refuse(whyNot(r), r.status);
}
const leave = (cfg, token) => send(cfg, "POST", "/auth/logout", { body: {}, token }).catch(() => {});

/** Sessão aberta deste acesso, ou entra. Pedidos juntos dividem o mesmo login. `bad`: token que o painel acabou de recusar. */
async function tokenOf(cfg, bad = "") {
  const key = keyOf(cfg); let s = sessions.get(key);
  if (s?.token && s.token !== bad) return s.token;
  if (!s) { s = {}; sessions.set(key, s); }
  s.entering ||= login(cfg).then(({ token, dns }) => {
    s.token = token; s.dns = dns; clearTimeout(s.timer);
    if (sessions.get(key) !== s) { void leave(cfg, token); return; } // encerrada enquanto entrava
    s.timer = setTimeout(() => { if (sessions.get(key) === s) sessions.delete(key); void leave(cfg, token); }, keepMs()); s.timer.unref?.();
  }, (e) => { if (sessions.get(key) === s) sessions.delete(key); clearTimeout(s.timer); throw e; }).finally(() => { s.entering = null; });
  await s.entering; return s.token;
}
/** Sai do painel e esquece uma recusa anterior: usado ao trocar o acesso, remover o painel ou testar de novo. */
export async function sigmaEndSession(cfg) {
  const key = keyOf(cfg); const s = sessions.get(key);
  sessions.delete(key); refused.delete(key); clearTimeout(s?.timer);
  if (s?.token) await leave(cfg, s.token);
}

/** Pedido com sessão. 401 quer dizer que nada foi executado: entra de novo e repete uma vez. 429 espera; o resto nunca é repetido aqui. */
async function call(cfg, method, path, options = {}) {
  let token = await tokenOf(cfg); let again = false;
  for (let turn = 0; ; turn += 1) {
    const r = await send(cfg, method, path, { ...options, token });
    if (r.status === 401 && !again) { again = true; token = await tokenOf(cfg, token); continue; }
    if (r.status === 429 && turn < 3 && !(r.wait > 20)) { await sleep(test() ? 5 : (r.wait || 3) * 1000 + Math.random() * 400); continue; }
    if (r.status === 401) throw new AppError(422, "RENEW_LOGIN", "O Sigma encerrou a sessão da sua conta. Confira o usuário e a senha em Painéis → Editar painel.");
    if (!r.json && !(r.ok && !r.text.trim()) && r.status !== 429) throw new AppError(502, "RENEW_PANEL_ANSWER", `O Sigma não respondeu como esperado (HTTP ${r.status}). Se continuar, ligue este painel pelo token da API de Revenda.`);
    return r;
  }
}
const answer = (r, over = {}) => ({ ok: r.ok, status: r.status, data: r.json?.data, meta: r.json?.meta || null, error: r.status === 403 ? "permission_denied" : "", said: r.said || (r.status === 402 ? "sem crédito suficiente" : ""), ...over });
const pages = ({ page = 1, per_page: perPage = 100 } = {}) => ({ page, perPage });

/** As rotas da API de Revenda que o DeltaTV usa, traduzidas para as da tela do painel. */
export async function sigmaPanel(cfg, method, path, { query = {}, body = null } = {}) {
  const [root, id, act] = path.split("/").filter(Boolean);
  if (path === "/me") { const r = await call(cfg, "GET", "/auth/me"); const me = r.json?.data || r.json || {}; return answer(r, { data: { creditsBalance: me.credits, // membership_total fica de fora: por aqui não sabemos se vem em reais ou centavos
      membership: { ...me, membership_total: null, membership_expiry_date: String(me.membership_expiry_date || "").slice(0, 10) } } }); }
  if (path === "/packages" || path === "/me/dns") { // os pacotes e os DNS vêm dentro de cada servidor
    const r = await call(cfg, "GET", "/servers", { query: pages(query) }); if (!r.ok) return answer(r);
    const servers = r.json?.data || [];
    if (root === "packages") return answer(r, { data: servers.filter((s) => !/^inactive$/i.test(s.status || "")).flatMap((s) => (s.packages || []).map((p) => ({ ...p, server_id: p.server_id || s.id, server: p.server || s.name }))) });
    const own = sessions.get(keyOf(cfg))?.dns || {};
    return answer(r, { data: servers.flatMap((s) => String(own[s.id] || s.dns_list || "").split(/[\s,;]+/).filter(Boolean).map((dns) => ({ server_name: s.name, dns }))) });
  }
  if (root === "customers" && id === "by-username") {
    const username = decodeURIComponent(act); // a busca do painel é por pedaço: vale só o usuário idêntico
    const r = await call(cfg, "GET", "/customers", { query: { ...pages(), username } }); if (!r.ok) return answer(r);
    const hits = (r.json?.data || []).filter((c) => String(c?.username) === username && !c.deleted_at);
    if (!hits.length && Number(r.json?.meta?.last_page) > 1) throw new AppError(409, "PANEL_DUPLICATE_USERNAME", `Há usuários parecidos demais com ${username} no Sigma. Renove direto no painel.`);
    return hits.length === 1 ? answer(r, { data: hits[0] }) : answer(r, { ok: false, status: hits.length ? 409 : 404, data: null });
  }
  if (path === "/customers" && method === "GET") return answer(await call(cfg, "GET", "/customers", { query: pages(query) }));
  if ((path === "/customers" && method === "POST") || (root === "customers" && id && ((method === "GET" && !act) || (method === "POST" && act === "renew")))) return answer(await call(cfg, method, path, { body }));
  if (root === "customers" && id && ((method === "DELETE" && !act) || (method === "PUT" && act === "toggle-status"))) return answer(await call(cfg, method, path, { body: method === "PUT" ? {} : null }));
  if (root === "customers" && id && method === "PUT" && !act) { // a tela grava a ficha inteira: lê a de agora e troca só o que mudou
    const now = await call(cfg, "GET", path); if (!now.ok || !now.json?.data?.id) return answer(now, { ok: false });
    const { plan_price: _price, ...card } = now.json.data; // o preço volta em outro formato: sem mandar, ele fica como está (sigmaUpdate confere)
    return answer(await call(cfg, "PUT", path, { body: { ...card, ...body } }));
  }
  throw new AppError(409, "PANEL_UNSUPPORTED", "Isso só funciona com o Sigma ligado pelo token da API de Revenda.");
}
