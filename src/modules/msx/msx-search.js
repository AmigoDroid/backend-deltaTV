import { relayXtream } from "./msx-relay.js";
import { AppError } from "../../shared/errors.js";

/**
 * Busca do MSX FEITA NO SERVIDOR.
 *
 * Antes, a TV baixava o catálogo inteiro do provedor (dezenas de MB de JSON) para filtrar por nome: travava o aparelho,
 * estourava o tempo e a pesquisa voltava vazia. Agora o servidor guarda uma versão enxuta do catálogo (só id, nome, capa,
 * pasta, extensão, ano e nota), filtra e devolve no máximo `limit` itens, no mesmo formato do player_api.php.
 * Nada de URL de vídeo nem credencial sai daqui; a reprodução continua direta no provedor.
 */
const TTL_MS = 10 * 60_000;
const MAX_ACCOUNTS = 30;          // contas diferentes mantidas em memória
const MAX_ITEMS = 200_000;        // proteção contra listas absurdas
const cache = new Map();          // chave da conta+tipo -> { at, items }
const building = new Map();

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

async function build(cred, kind) {
  const def = KINDS[kind], out = [], seen = new Set();
  const add = (list) => { for (const x of list) { const s = slim(kind, x); if (s && !seen.has(String(s[def.id])) && out.length < MAX_ITEMS) { seen.add(String(s[def.id])); out.push(s); } } };
  let whole = [];
  try { whole = parse(await relayXtream(cred, { action: def.list })); } catch { /* painel grande demais: cai para pasta por pasta */ }
  add(whole);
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
  return { items: out, complete: !failed };
}

async function catalog(cred, kind) {
  const key = `${cred.baseUrl}\0${cred.username}\0${cred.password}\0${kind}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.items;
  let p = building.get(key);
  if (!p) {
    p = build(cred, kind).then((r) => {
      // catálogo incompleto fica só 1 minuto, para tentar de novo logo
      cache.delete(key); cache.set(key, { at: r.complete ? Date.now() : Date.now() - TTL_MS + 60_000, items: r.items });
      while (cache.size > MAX_ACCOUNTS * 3) cache.delete(cache.keys().next().value);
      return r.items;
    }).finally(() => building.delete(key));
    building.set(key, p);
  }
  return p;
}

/** Procura por nome (sem acento, todas as palavras em qualquer ordem). Devolve itens no formato do Xtream. */
export async function searchCatalog(cred, kind, q, { categoryId = "", limit = 60 } = {}) {
  if (!KINDS[kind]) throw new AppError(400, "MSX_PARAM_INVALID", "Tipo inválido.");
  const words = plain(q).split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length) return [];
  const items = await catalog(cred, kind);
  const out = [];
  for (const x of items) {
    if (categoryId && x.category_id !== categoryId) continue;
    if (words.every((w) => x._k.includes(w))) {
      const { _k, ...pub } = x;
      out.push(pub);
      if (out.length >= limit) break;
    }
  }
  // quem começa com a busca vem primeiro
  const first = words[0];
  out.sort((a, b) => (plain(a.name).startsWith(first) ? 0 : 1) - (plain(b.name).startsWith(first) ? 0 : 1));
  return out;
}

export const forgetSearchCache = () => { cache.clear(); building.clear(); };
