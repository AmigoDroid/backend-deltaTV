import { createHash } from "node:crypto";
import { relayXtream } from "./msx-relay.js";
import { AppError } from "../../shared/errors.js";

/**
 * Busca do MSX FEITA NO SERVIDOR.
 *
 * Antes, a TV baixava o catálogo inteiro do provedor (dezenas de MB de JSON) para filtrar por nome: travava o aparelho,
 * estourava o tempo e a pesquisa voltava vazia. Agora o servidor guarda uma versão enxuta do catálogo (só id, nome, capa,
 * pasta, extensão, ano e nota), filtra e devolve no máximo `limit` itens, no mesmo formato do player_api.php.
 * Nada de URL de vídeo nem credencial sai daqui; a reprodução continua direta no provedor.
 *
 * Memória: a tela inicial do MSX já faz esta busca, então cada TV que abre o app traz um catálogo. Por isso ele fica compacto (dois blocos de
 * texto, e não milhares de objetos), catálogos iguais de contas diferentes viram um só, há um teto em MB, e o que venceu sai sozinho.
 */
const TTL_MS = 10 * 60_000;
const MAX_KEYS = 2000;            // contas lembradas: com o catálogo compartilhado, cada uma ocupa poucos bytes
const MAX_ITEMS = 200_000;        // proteção contra listas absurdas
const MAX_CACHE_BYTES = Math.min(1024, Math.max(16, Number(process.env.MSX_SEARCH_CACHE_MB) || 96)) * 1024 * 1024;
const MAX_BUILDS = 4;             // catálogos baixados por vez: cada lista pode ter 32 MB
const cache = new Map();          // chave da conta+tipo -> { at, pack }, do mais antigo para o mais novo em uso
const building = new Map();
let active = 0; const line = [];
let sweeper = null;

const KINDS = {
  live: { list: "get_live_streams", cats: "get_live_categories", id: "stream_id" },
  movie: { list: "get_vod_streams", cats: "get_vod_categories", id: "stream_id" },
  series: { list: "get_series", cats: "get_series_categories", id: "series_id" },
};

export const plain = (v) => String(v ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

function slim(kind, x) {
  const id = x?.[KINDS[kind].id];
  if (id == null || id === "") return null;
  const name = String(x.name ?? "");
  const cat = x.category_id != null ? String(x.category_id) : (Array.isArray(x.category_ids) && x.category_ids.length ? String(x.category_ids[0]) : "");
  const o = { [KINDS[kind].id]: id, name, category_id: cat, _k: plain(name) };
  if (kind === "series") { o.cover = x.cover || ""; o.year = x.year ?? x.releaseDate ?? x.release_date ?? ""; }
  else o.stream_icon = x.stream_icon || "";
  if (kind === "movie") o.container_extension = x.container_extension || "mp4";
  if (kind !== "live") o.rating = x.rating ?? 0;
  return o;
}

const parse = (buf) => { try { const v = JSON.parse(buf.toString("utf8")); return Array.isArray(v) ? v : []; } catch { return []; } };
const flat = (v) => v.replace(/[\r\n]+/g, " ");

/**
 * Catálogo compacto. `names`: um nome por linha, já sem acento, para procurar; `rows`: o JSON de cada item, na mesma ordem.
 * `nameAt` e `rowAt` dizem onde cada linha começa; `cat` é o número da pasta em `cats`.
 */
function pack(items) {
  const cats = []; const catNo = new Map(); const n = items.length;
  const cat = new Uint32Array(n); const nameAt = new Uint32Array(n + 1); const rowAt = new Uint32Array(n + 1); const names = []; const rows = [];
  for (let i = 0; i < n; i += 1) {
    const { _k, ...pub } = items[i]; const name = `${flat(_k)}\n`; const row = JSON.stringify(pub); names.push(name); rows.push(row);
    nameAt[i + 1] = nameAt[i] + Buffer.byteLength(name); rowAt[i + 1] = rowAt[i] + Buffer.byteLength(row);
    if (!catNo.has(pub.category_id)) { catNo.set(pub.category_id, cats.length); cats.push(pub.category_id); }
    cat[i] = catNo.get(pub.category_id);
  }
  const p = { n, names: Buffer.from(names.join("")), rows: Buffer.from(rows.join("")), nameAt, rowAt, cat, cats };
  p.bytes = p.names.length + p.rows.length + nameAt.byteLength + rowAt.byteLength + cat.byteLength;
  p.hash = createHash("sha256").update(p.names).update(p.rows).digest("hex");
  return p;
}
/** Linha que contém o byte `pos`. */
function lineAt(starts, n, pos) { let a = 0, b = n - 1; while (a < b) { const m = (a + b + 1) >> 1; if (starts[m] <= pos) a = m; else b = m - 1; } return a; }

/* ---------- o que fica guardado ---------- */
const kept = () => { const seen = new Set(); let bytes = 0; for (const { pack: p } of cache.values()) if (!seen.has(p)) { seen.add(p); bytes += p.bytes; } return { bytes, packs: seen.size }; };
/** Para testes e diagnóstico. */
export const searchCacheStats = () => ({ keys: cache.size, ...kept() });
function sweep(now = Date.now()) {
  for (const [k, v] of cache) if (now - v.at >= TTL_MS) cache.delete(k);
  if (!cache.size && sweeper) { clearInterval(sweeper); sweeper = null; }
}
function keep(key, at, p) {
  for (const v of cache.values()) if (v.pack.hash === p.hash) { p = v.pack; break; } // outra conta já trouxe o mesmo catálogo
  cache.delete(key); cache.set(key, { at, pack: p });
  // Passou do teto: saem as contas há mais tempo sem uso. A que acabou de entrar fica.
  while (cache.size > 1 && (cache.size > MAX_KEYS || kept().bytes > MAX_CACHE_BYTES)) cache.delete(cache.keys().next().value);
  if (!sweeper) { sweeper = setInterval(sweep, 60_000); sweeper.unref?.(); }
  return p;
}
async function turn() {
  if (active >= MAX_BUILDS) await new Promise((go) => line.push(go)); else active += 1; // quem sai passa a vaga adiante
  return () => { const next = line.shift(); if (next) next(); else active -= 1; };
}

async function build(cred, kind) {
  const def = KINDS[kind], out = [], seen = new Set();
  const add = (list) => { for (const x of list) { const s = slim(kind, x); if (s && !seen.has(String(s[def.id])) && out.length < MAX_ITEMS) { seen.add(String(s[def.id])); out.push(s); } } };
  // A lista inteira é lida e largada aqui mesmo: guardá-la numa variável a manteria na memória durante as próximas consultas.
  try { add(parse(await relayXtream(cred, { action: def.list }))); } catch { /* painel grande demais: cai para pasta por pasta */ }
  const tagged = out.some((x) => x.category_id);
  // A lista geral costuma vir cortada/vazia em painéis grandes: completa pasta por pasta (3 ao mesmo tempo).
  let cats = [];
  try { cats = parse(await relayXtream(cred, { action: def.cats })); } catch { /* sem categorias */ }
  const have = new Set(out.map((x) => x.category_id));
  const todo = cats.map((c) => String(c?.category_id ?? "")).filter((id) => /^[A-Za-z0-9_-]{1,40}$/.test(id) && (!out.length || (tagged && !have.has(id))));
  let failed = 0;
  const worker = async () => { for (let id; (id = todo.shift()) !== undefined;) { try { add(parse(await relayXtream(cred, { action: def.list, category_id: id }))); } catch { failed++; } } };
  await Promise.all([worker(), worker(), worker()]);
  if (!out.length && failed) throw new AppError(502, "PROVIDER_UNREACHABLE", "Não foi possível carregar o catálogo do provedor.");
  return { pack: pack(out), complete: !failed };
}

async function catalog(cred, kind) {
  const key = `${cred.baseUrl}\0${cred.username}\0${cred.password}\0${kind}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) { cache.delete(key); cache.set(key, hit); return hit.pack; } // em uso: vai para o fim da fila
  let p = building.get(key);
  if (!p) {
    p = (async () => {
      const release = await turn();
      try {
        const r = await build(cred, kind);
        // catálogo incompleto fica só 1 minuto, para tentar de novo logo
        return keep(key, r.complete ? Date.now() : Date.now() - TTL_MS + 60_000, r.pack);
      } finally { release(); }
    })().finally(() => building.delete(key));
    building.set(key, p);
  }
  return p;
}

/** Procura por nome (sem acento, todas as palavras em qualquer ordem). Devolve itens no formato do Xtream. */
export async function searchCatalog(cred, kind, q, { categoryId = "", limit = 60 } = {}) {
  if (!KINDS[kind]) throw new AppError(400, "MSX_PARAM_INVALID", "Tipo inválido.");
  const words = plain(q).split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length) return [];
  const p = await catalog(cred, kind);
  const out = [];
  const only = categoryId ? p.cats.indexOf(categoryId) : -1;
  if (categoryId && only < 0) return [];
  // Salta direto para as linhas que têm a palavra mais longa (a mais rara) e confere as outras só nelas.
  const main = [...words].sort((a, b) => b.length - a.length)[0]; const rest = words.filter((w) => w !== main);
  for (let pos = p.names.indexOf(main); pos >= 0 && p.n;) {
    const i = lineAt(p.nameAt, p.n, pos); const end = p.nameAt[i + 1];
    if ((only < 0 || p.cat[i] === only) && (!rest.length || rest.every((w) => p.names.subarray(p.nameAt[i], end).includes(w)))) {
      out.push(JSON.parse(p.rows.toString("utf8", p.rowAt[i], p.rowAt[i + 1])));
      if (out.length >= limit) break;
    }
    pos = end < p.names.length ? p.names.indexOf(main, end) : -1;
  }
  // quem começa com a busca vem primeiro
  const first = words[0];
  out.sort((a, b) => (plain(a.name).startsWith(first) ? 0 : 1) - (plain(b.name).startsWith(first) ? 0 : 1));
  return out;
}

export const forgetSearchCache = () => { cache.clear(); building.clear(); sweep(); };
