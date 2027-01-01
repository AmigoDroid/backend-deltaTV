import { createHash } from "node:crypto";
import { safeGet } from "../../shared/ssrf.js";
import { AppError } from "../../shared/errors.js";

/**
 * Relay SOMENTE-LEITURA do catálogo Xtream (player_api.php) para o MSX.
 *
 * Por quê: a interface do MSX roda num NAVEGADOR de TV. Painéis Xtream quase nunca enviam Access-Control-Allow-Origin,
 * então a consulta direta do navegador ao painel falha (XHR "status 0") e as listas de canais/filmes/séries não carregam.
 * O servidor faz essa consulta (JSON pequeno, por categoria) e devolve para a interface, na mesma origem.
 * A REPRODUÇÃO continua direta no provedor (o <video> nativo não precisa de CORS): nenhum vídeo passa por aqui.
 *
 * Segurança: lista fechada de ações e de parâmetros; o destino vem da ativação (banco), nunca do cliente;
 * safeGet valida o destino a cada salto (SSRF / DNS rebinding); usuário/senha não entram em logs nem em chave de cache.
 */
const UA = "Mozilla/5.0";
const MAX_BYTES = 32 * 1024 * 1024;       // listas grandes (ex.: "todos os canais") ainda cabem
const TTL_MS = 60_000;
const MAX_ENTRIES = 200;
const MAX_CACHED_BYTES = 4 * 1024 * 1024; // respostas maiores não ficam em memória
const MAX_TOTAL_BYTES = 48 * 1024 * 1024; // soma de tudo o que fica guardado: 200 respostas de 4 MB dariam 800 MB
const TRIES = 2;

// ação -> parâmetros permitidos
export const RELAY_ACTIONS = new Map([
  ["get_account_info", []],
  ["get_live_categories", []],
  ["get_live_streams", ["category_id"]],
  ["get_vod_categories", []],
  ["get_vod_streams", ["category_id"]],
  ["get_series_categories", []],
  ["get_series", ["category_id"]],
  ["get_series_info", ["series_id"]],
  ["get_vod_info", ["vod_id"]],
  ["get_short_epg", ["stream_id", "limit"]],
]);
const VALUE = /^[A-Za-z0-9_-]{1,40}$/;
const cache = new Map();
let cachedBytes = 0;
function drop(key) { const old = cache.get(key); if (old) { cachedBytes -= old.body.length; cache.delete(key); } }
function keep(key, body) {
  const now = Date.now(); drop(key);
  for (const [k, v] of cache) { if (now - v.at < TTL_MS) break; drop(k); } // em ordem de chegada: os vencidos estão no começo
  cache.set(key, { at: now, body }); cachedBytes += body.length;
  while (cache.size > MAX_ENTRIES || cachedBytes > MAX_TOTAL_BYTES) drop(cache.keys().next().value);
}
/** Para testes e diagnóstico. */
export const relayCacheStats = () => ({ entries: cache.size, bytes: cachedBytes });

export function buildRelayUrl({ baseUrl, username, password }, query = {}) {
  const action = typeof query.action === "string" ? query.action : "";
  const allowed = RELAY_ACTIONS.get(action);
  if (!allowed) throw new AppError(400, "MSX_ACTION_NOT_ALLOWED", "Ação não permitida.");
  const url = new URL(`${baseUrl}/player_api.php`);
  url.searchParams.set("username", username);
  url.searchParams.set("password", password);
  url.searchParams.set("action", action);
  for (const name of allowed) {
    const v = query[name];
    if (v === undefined || v === "") continue;
    if (typeof v !== "string" || !VALUE.test(v)) throw new AppError(400, "MSX_PARAM_INVALID", `Parâmetro inválido: ${name}.`);
    url.searchParams.set(name, v);
  }
  return url;
}

async function readBody(res) {
  const chunks = [];
  let size = 0;
  for await (const c of res) {
    size += c.length;
    if (size > MAX_BYTES) { res.destroy(); throw new AppError(502, "PROVIDER_RESPONSE_TOO_LARGE", "Resposta do provedor grande demais."); }
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

/** Consulta o painel e devolve o corpo JSON (Buffer). */
const inflight = new Map();
export function relayXtream(cred, query, opts = {}) {
  const url = buildRelayUrl(cred, query);
  // Pedidos idênticos ao mesmo tempo (vários aparelhos / várias abas) viram UM só download do provedor.
  const key = createHash("sha256").update(`${cred.baseUrl}\0${cred.username}\0${url.search}`).digest("hex");
  if (opts.fetcher) return relayOnce(cred, url, opts);
  let p = inflight.get(key);
  if (!p) { p = relayOnce(cred, url, opts).finally(() => inflight.delete(key)); inflight.set(key, p); }
  return p;
}

async function relayOnce(cred, url, { fetcher = safeGet } = {}) {
  const wholeList = !url.searchParams.get("category_id") && /^get_(live_streams|vod_streams|series)$/.test(url.searchParams.get("action"));
  const timeoutMs = wholeList ? 60000 : 15000;
  const key = createHash("sha256").update(`${cred.baseUrl}\0${cred.username}\0${cred.password}\0${url.searchParams.get("action")}\0${url.searchParams.get("category_id") ?? ""}\0${url.searchParams.get("series_id") ?? ""}\0${url.searchParams.get("vod_id") ?? ""}\0${url.searchParams.get("stream_id") ?? ""}`).digest("hex");
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.body;

  let lastStatus = 0;
  for (let i = 0; i < TRIES; i++) {
    let res;
    try {
      res = await fetcher(url.href, { headers: { "user-agent": UA, accept: "application/json" }, timeoutMs });
    } catch (err) {
      if (err instanceof AppError && err.status === 400) throw err; // destino bloqueado (SSRF): não adianta repetir
      lastStatus = 0;
      if (i < TRIES - 1) await new Promise((r) => setTimeout(r, 400));
      continue;
    }
    try {
      lastStatus = res.statusCode;
      if (res.statusCode !== 200) { res.resume(); if (i < TRIES - 1) await new Promise((r) => setTimeout(r, 400)); continue; }
      const body = await readBody(res);
      const first = body.toString("utf8", 0, 64).trimStart()[0];
      if (first !== "[" && first !== "{") { lastStatus = 200; if (i < TRIES - 1) await new Promise((r) => setTimeout(r, 400)); continue; } // HTML/vazio
      if (body.length <= MAX_CACHED_BYTES) keep(key, body);
      return body;
    } finally { res.destroy(); }
  }
  throw new AppError(502, "PROVIDER_UNREACHABLE", lastStatus
    ? `O provedor respondeu de forma inválida (${lastStatus}).`
    : "Não foi possível consultar o servidor do provedor.");
}

export const forgetRelayCache = () => { cache.clear(); cachedBytes = 0; };
