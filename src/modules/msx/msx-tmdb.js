import { safeGet } from "../../shared/ssrf.js";
import { AppError } from "../../shared/errors.js";

/**
 * TMDB para o MSX: capa, banner (backdrop), sinopse, gêneros, duração, nota, classificação, elenco e fotos dos episódios.
 * Mesma lógica de busca/pontuação do TmdbTask do app Roku, mas feita NO SERVIDOR: o navegador da TV faz 1 chamada
 * (/tmdb/details) em vez de buscar + detalhar, e o token do TMDB nunca sai da VPS.
 *
 * Só metadados e URLs de imagem do TMDB: nunca URL Xtream nem credencial do provedor. O destino é fixo (api.themoviedb.org);
 * o cliente só escolhe tipo/título/ano (ou id/temporada), nunca o caminho.
 *
 * Credencial (variável de ambiente): TMDB_ACCESS_TOKEN (token v4 "Read Access Token") ou TMDB_API_KEY (chave v3, 32 hex).
 */
const API = "https://api.themoviedb.org/3";
const IMG = "https://image.tmdb.org/t/p";
const UA = "Mozilla/5.0";
const MAX_BYTES = 2 * 1024 * 1024;
const HIT_TTL_MS = 6 * 3600_000;
const MISS_TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 600;
const MIN_SCORE = 75;           // abaixo disso não atribui capa/sinopse de outro título
const RATE_PER_MIN = 90;        // por ativação
const cache = new Map();
const inflight = new Map();
const hits = new Map();

export function tmdbCredential(env = process.env) {
  const raw = String(env.TMDB_ACCESS_TOKEN || env.TMDB_READ_ACCESS_TOKEN || env.TMDB_API_KEY || env.TMDB_KEY || "").trim();
  if (!raw) return null;
  return /^[a-f0-9]{32}$/i.test(raw) ? { key: raw } : { bearer: raw };
}

/* ---------- título, ano e pontuação (porte do TmdbTask.brs) ---------- */
const thisYear = () => new Date().getFullYear();
const validYear = (y) => Number(y) >= 1900 && Number(y) <= thisYear() + 1;

export function yearOf(raw) {
  const s = String(raw ?? "");
  const tagged = s.match(/[(\[]\s*((?:19|20)\d\d)\s*[)\]]/);
  if (tagged && validYear(tagged[1])) return tagged[1];
  const tail = s.match(/(?:^|[\s._-])((?:19|20)\d\d)\s*$/);
  return tail && tail.index > 0 && validYear(tail[1]) ? tail[1] : "";
}

export function cleanTitle(raw) {
  let t = String(raw ?? "")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\.(mkv|mp4|avi|ts)$/i, " ")
    .replace(/\b(2160p|1080p|720p|480p|4k|uhd|fhd|hd|sd|web-?dl|webrip|blu-?ray|dublado|legendado|dual audio|dub|leg)\b/gi, " ");
  const y = yearOf(t);
  if (y) t = t.replace(new RegExp(`\\(\\s*${y}\\s*\\)`, "g"), " ").replace(new RegExp(`(?:^|\\s)${y}\\s*$`), " ");
  t = t.replace(/\s+/g, " ").trim().replace(/^[\s:\-–|]+|[\s:\-–|]+$/g, "").trim();
  return t.slice(0, 120);
}

const canonical = (v) => String(v ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");

export function scoreEntry(queryTitle, year, entry, kind) {
  const query = canonical(queryTitle);
  if (!query || !entry) return 0;
  const tv = kind === "tv";
  const first = canonical(tv ? entry.name : entry.title);
  const second = canonical(tv ? entry.original_name : entry.original_title);
  const release = String((tv ? entry.first_air_date : entry.release_date) || "");
  let score = 0;
  if (first === query || second === query) score = 100;
  else if (query.length > 5 && (first.startsWith(query) || second.startsWith(query))) score = 77;
  else if (first.length > 5 && query.startsWith(first)) score = 76;
  else if (second.length > 5 && query.startsWith(second)) score = 76;
  if (year) {
    const ry = yearOf(`(${release.slice(0, 4)})`);
    if (ry === year) score += 12;
    else if (ry && Math.abs(Number(year) - Number(ry)) > 1) score -= 40;
  }
  return score;
}

/* ---------- HTTP ---------- */
async function readBody(res) {
  const chunks = [];
  let size = 0;
  for await (const c of res) {
    size += c.length;
    if (size > MAX_BYTES) { res.destroy(); throw new AppError(502, "TMDB_RESPONSE_TOO_LARGE", "Resposta do TMDB grande demais."); }
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function tmdbGet(path, params, { fetcher = safeGet, cred = tmdbCredential() } = {}) {
  if (!cred) throw new AppError(503, "TMDB_NOT_CONFIGURED", "TMDB não configurado.");
  const url = new URL(`${API}/${path}`);
  for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, String(v));
  if (cred.key) url.searchParams.set("api_key", cred.key);
  const headers = { "user-agent": UA, accept: "application/json" };
  if (cred.bearer) headers.authorization = `Bearer ${cred.bearer}`;
  let status = 0;
  for (let i = 0; i < 2; i++) {
    let res;
    try { res = await fetcher(url.href, { headers, timeoutMs: 9000 }); }
    catch (err) {
      if (err instanceof AppError && err.status === 400) throw err;
      if (i === 0) { await new Promise((r) => setTimeout(r, 300)); continue; }
      break;
    }
    try {
      status = res.statusCode;
      if (status === 401 || status === 403) { res.resume(); throw new AppError(503, "TMDB_NOT_CONFIGURED", "TMDB recusou a credencial."); }
      if (status === 429) { res.resume(); throw new AppError(429, "TMDB_RATE_LIMITED", "Limite de consultas do TMDB atingido."); }
      if (status === 404) { res.resume(); return null; }
      if (status !== 200) { res.resume(); if (i === 0 && status >= 500) { await new Promise((r) => setTimeout(r, 300)); continue; } break; }
      try { return JSON.parse((await readBody(res)).toString("utf8")); }
      catch (err) { if (err instanceof AppError) throw err; break; }
    } finally { res.destroy(); }
  }
  throw new AppError(502, "TMDB_UNREACHABLE", status ? `O TMDB respondeu de forma inválida (${status}).` : "Não foi possível consultar o TMDB.");
}

/* ---------- normalização (só campos de exibição, tamanho limitado) ---------- */
const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const imgPath = (p) => (typeof p === "string" && /^\/[A-Za-z0-9._-]{4,80}$/.test(p) ? p : "");
const img = (size, p) => { const x = imgPath(p); return x ? `${IMG}/${size}${x}` : ""; };

function ageRating(d, tv) {
  const list = tv ? d.content_ratings?.results : d.release_dates?.results;
  const br = Array.isArray(list) ? list.find((r) => r && r.iso_3166_1 === "BR") : null;
  if (!br) return "";
  const c = tv ? br.rating : (Array.isArray(br.release_dates) ? (br.release_dates.find((x) => x && x.certification) || {}).certification : "");
  return /^(L|10|12|14|16|18)$/i.test(String(c || "").trim()) ? String(c).trim().toUpperCase() : "";
}

/** Títulos que o TMDB recomenda a partir deste (a tela casa com o que existe na lista do usuário). */
function recs(d, tv) {
  const pick = (v) => (Array.isArray(v?.results) ? v.results : []);
  const seen = new Set(), out = [];
  for (const r of [...pick(d.recommendations), ...pick(d.similar)]) {   // recomendados primeiro, depois similares
    const title = str(tv ? r.name : r.title, 120);
    if (!title || seen.has(r.id ?? title)) continue;
    seen.add(r.id ?? title);
    out.push({
      title,
      original: str(tv ? r.original_name : r.original_title, 120),
      year: yearOf(`(${String((tv ? r.first_air_date : r.release_date) || "").slice(0, 4)})`),
      poster: img("w185", r.poster_path),
    });
    if (out.length >= 40) break;
  }
  return out;
}

function shape(d, tv, tmdbId) {
  const names = (a, n) => (Array.isArray(a) ? a.map((x) => str(x && x.name, 60)).filter(Boolean).slice(0, n) : []);
  const crew = Array.isArray(d.credits?.crew) ? d.credits.crew : [];
  const votes = Number(d.vote_count) || 0, avg = Number(d.vote_average) || 0;
  const minutes = tv ? Number(Array.isArray(d.episode_run_time) ? d.episode_run_time[0] : 0) || 0 : Number(d.runtime) || 0;
  return {
    tmdbId: String(tmdbId),
    kind: tv ? "series" : "movie",
    title: str(tv ? d.name : d.title, 160),
    tagline: str(d.tagline, 200),
    overview: str(d.overview, 1500),
    poster: img("w500", d.poster_path),
    backdrop: img("w780", d.backdrop_path),
    year: yearOf(`(${String((tv ? d.first_air_date : d.release_date) || "").slice(0, 4)})`),
    genres: names(d.genres, 4),
    runtime: minutes > 0 ? minutes : 0,
    rating: votes > 0 && avg > 0 && avg <= 10 ? avg.toFixed(1) : "",
    age: ageRating(d, tv),
    seasons: tv ? Number(d.number_of_seasons) || 0 : 0,
    episodes: tv ? Number(d.number_of_episodes) || 0 : 0,
    director: tv ? names(d.created_by, 3).join(", ") : names(crew.filter((c) => c && c.job === "Director"), 2).join(", "),
    directorLabel: tv ? "Criação" : "Direção",
    cast: names(d.credits?.cast, 6).join(", "),
    recs: recs(d, tv),
  };
}

/* ---------- cache pequeno em memória ---------- */
function remember(key, value, ttl) {
  cache.delete(key); cache.set(key, { at: Date.now(), ttl, value });
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
  return value;
}
function recall(key) {
  const hit = cache.get(key);
  return hit && Date.now() - hit.at < hit.ttl ? hit : null;
}
const once = (key, work) => {
  if (inflight.has(key)) return inflight.get(key);
  const p = work().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
};

export function allow(who, now = Date.now(), limit = RATE_PER_MIN) {
  const slot = hits.get(who) || { at: now, n: 0 };
  if (now - slot.at > 60_000) { slot.at = now; slot.n = 0; }
  slot.n++; hits.set(who, slot);
  if (hits.size > 2000) hits.delete(hits.keys().next().value);
  if (slot.n > limit) throw new AppError(429, "TMDB_RATE_LIMITED", "Muitas consultas. Tente de novo em instantes.");
}

/* ---------- operações ---------- */
/** Acha o título no TMDB e devolve os detalhes de exibição, ou null quando não há correspondência confiável. */
export async function tmdbDetails({ kind, title, year }, opts = {}) {
  const tv = kind === "series";
  const q = cleanTitle(title);
  if (!q) return null;
  const y = year && validYear(year) ? String(year) : yearOf(title);
  const key = `d2|${tv ? "tv" : "movie"}|${canonical(q)}|${y}`;
  const hit = recall(key);
  if (hit) return hit.value;
  return once(key, async () => {
    const search = await tmdbGet(`search/${tv ? "tv" : "movie"}`, { language: "pt-BR", include_adult: "false", page: 1, query: q }, opts);
    let match = null, best = 0;
    for (const entry of Array.isArray(search?.results) ? search.results : []) {
      const s = scoreEntry(q, y, entry, tv ? "tv" : "movie");
      if (s > best) { best = s; match = entry; }
    }
    if (!match || best < MIN_SCORE) return remember(key, null, MISS_TTL_MS);
    const full = await tmdbGet(`${tv ? "tv" : "movie"}/${Number(match.id)}`, { language: "pt-BR", append_to_response: tv ? "credits,content_ratings,recommendations,similar" : "credits,release_dates,recommendations,similar" }, opts);
    const out = shape({ ...match, ...(full || {}) }, tv, match.id);
    return remember(key, out, HIT_TTL_MS);
  });
}

/** Fotos, nomes e sinopses dos episódios de uma temporada: { [numero]: { still, name, overview, runtime } } */
export async function tmdbSeason({ id, season }, opts = {}) {
  const key = `s|${id}|${season}`;
  const hit = recall(key);
  if (hit) return hit.value;
  return once(key, async () => {
    const data = await tmdbGet(`tv/${Number(id)}/season/${Number(season)}`, { language: "pt-BR" }, opts);
    const episodes = {};
    for (const e of Array.isArray(data?.episodes) ? data.episodes : []) {
      const n = Number(e && e.episode_number);
      if (!n) continue;
      episodes[n] = { still: img("w300", e.still_path), name: str(e.name, 120), overview: str(e.overview, 400), runtime: Number(e.runtime) || 0 };
    }
    return remember(key, episodes, data ? HIT_TTL_MS : MISS_TTL_MS);
  });
}

/* ---------- imagens: o servidor busca no TMDB e entrega pelo mesmo endereço do app (a TV não precisa falar HTTPS com image.tmdb.org) ---------- */
const IMG_SIZES = new Set(["w92", "w154", "w185", "w300", "w342", "w500", "w780", "w1280"]);
const IMG_FILE = /^[A-Za-z0-9_-]{6,60}\.(jpg|png)$/;
const IMG_MAX_ENTRIES = 120, IMG_MAX_BYTES = 1024 * 1024;
const imgCache = new Map();

/** { type, body } de uma imagem do TMDB, ou null se não existir. Só tamanhos e nomes de arquivo conhecidos. */
export async function tmdbImage({ size, file }, { fetcher = safeGet } = {}) {
  if (!IMG_SIZES.has(size) || !IMG_FILE.test(file)) throw new AppError(400, "MSX_PARAM_INVALID", "Imagem inválida.");
  const key = `${size}/${file}`, hit = imgCache.get(key);
  if (hit) { imgCache.delete(key); imgCache.set(key, hit); return hit; }
  let res;
  try { res = await fetcher(`${IMG}/${size}/${file}`, { headers: { "user-agent": UA, accept: "image/*" }, timeoutMs: 12000 }); }
  catch (err) { if (err instanceof AppError && err.status === 400) throw err; throw new AppError(502, "TMDB_UNREACHABLE", "Não foi possível buscar a imagem."); }
  try {
    if (res.statusCode === 404) { res.resume(); return null; }
    if (res.statusCode !== 200) { res.resume(); throw new AppError(502, "TMDB_UNREACHABLE", "Imagem indisponível."); }
    const chunks = []; let n = 0;
    for await (const c of res) { n += c.length; if (n > 4 * 1024 * 1024) { res.destroy(); throw new AppError(502, "TMDB_RESPONSE_TOO_LARGE", "Imagem grande demais."); } chunks.push(c); }
    const body = Buffer.concat(chunks), type = /\.png$/.test(file) ? "image/png" : "image/jpeg";
    const out = { type, body };
    if (body.length <= IMG_MAX_BYTES) { imgCache.set(key, out); if (imgCache.size > IMG_MAX_ENTRIES) imgCache.delete(imgCache.keys().next().value); }
    return out;
  } finally { res.destroy(); }
}

export const forgetTmdbCache = () => { cache.clear(); inflight.clear(); hits.clear(); imgCache.clear(); };
