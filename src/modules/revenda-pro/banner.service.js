/*
 * Gerador de banner: dados e imagens de filmes e séries do TMDB para a revenda montar a divulgação. O banner é desenhado no navegador;
 * aqui só saem consultas fechadas (o caminho nunca vem da tela) e a chave do TMDB nunca sai do servidor.
 *
 * Sem limite de geração por enquanto. Quando houver um (ex.: vídeo), a conta deve ser feita aqui, antes de entregar o conteúdo.
 */
import { AppError } from "../../shared/errors.js";
import { getTmdbToken, tmdbRequest } from "../settings/tmdb-settings.service.js";
import { tmdbImage } from "../msx/msx-tmdb.js";

export const FEATURE = "gerador-banner";
const API = "https://api.themoviedb.org/3/";
const HOUR = 3_600_000; const MAX_ENTRIES = 500; const MAX_ACTIVE = 10; const MAX_TEXT = 3_000_000;

/** Listas prontas da tela. `region` BR: datas e cartaz dos cinemas do Brasil. */
export const LISTS = {
  movie: { alta: "trending/movie/week", cinema: "movie/now_playing", breve: "movie/upcoming", populares: "movie/popular", avaliados: "movie/top_rated" },
  tv: { alta: "trending/tv/week", noar: "tv/on_the_air", populares: "tv/popular", avaliados: "tv/top_rated" },
};
/** Listas por gênero (número do gênero no TMDB): os mais vistos, com votos suficientes para não vir título desconhecido. */
export const GENRES = {
  movie: { acao: 28, aventura: 12, animacao: 16, comedia: 35, crime: 80, documentario: 99, drama: 18, familia: 10751, fantasia: 14, ficcao: 878, misterio: 9648, romance: 10749, suspense: 53, terror: 27 },
  tv: { acao: 10759, animacao: 16, comedia: 35, crime: 80, documentario: 99, drama: 18, familia: 10751, ficcao: 10765, infantil: 10762, misterio: 9648 },
};
export const LIST_KEYS = [...new Set([...Object.values(LISTS), ...Object.values(GENRES)].flatMap(Object.keys))];
/** O TMDB manda alguns gêneros em inglês (ou com nome estranho) mesmo pedindo português. */
const GENRE_PT = { "Action & Adventure": "Ação e aventura", "Sci-Fi & Fantasy": "Ficção e fantasia", "War & Politics": "Guerra e política", Kids: "Infantil", Soap: "Novela", Talk: "Entrevistas", News: "Notícias", Thriller: "Suspense", "Cinema TV": "Filme para TV" };

const cache = new Map(); const flying = new Map(); let active = 0;
export const forgetBannerCache = () => { cache.clear(); flying.clear(); };

async function ask(path, params, ttl) {
  const url = new URL(API + path); url.search = new URLSearchParams({ language: "pt-BR", ...params }).toString();
  const key = url.pathname + url.search; const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.body;
  if (flying.has(key)) return flying.get(key);
  const run = (async () => {
    const token = await getTmdbToken();
    if (!token) throw new AppError(503, "TMDB_NOT_CONFIGURED", "A busca de filmes e séries ainda não foi configurada. Fale com o suporte.");
    if (active >= MAX_ACTIVE) throw new AppError(429, "TMDB_BUSY", "Muita gente buscando agora. Tente de novo em alguns segundos.");
    active += 1;
    try {
      const reply = await tmdbRequest(url.href, token);
      if (reply.status === 404) throw new AppError(404, "TITLE_NOT_FOUND", "Título não encontrado no TMDB.");
      if (!reply.ok) throw new AppError(reply.status === 429 ? 429 : 502, "TMDB_UNAVAILABLE", "O TMDB não respondeu agora. Tente de novo em instantes.");
      const raw = await reply.text(); if (raw.length > MAX_TEXT) throw new Error("resposta grande demais");
      const body = JSON.parse(raw); cache.delete(key); cache.set(key, { body, until: Date.now() + ttl });
      if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
      return body;
    } catch (e) {
      if (hit && !(e instanceof AppError && e.status === 404)) return hit.body; // TMDB fora do ar: a última resposta ainda serve
      throw e instanceof AppError ? e : new AppError(502, "TMDB_UNAVAILABLE", "O TMDB não respondeu agora. Tente de novo em instantes.");
    } finally { active -= 1; }
  })().finally(() => flying.delete(key));
  flying.set(key, run); return run;
}

const FILE = /^\/[A-Za-z0-9_-]{6,60}\.(jpg|png)$/;
const file = (v) => (FILE.test(v || "") ? v.slice(1) : null);
const text = (v, n) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const ymd = (v) => (/^\d{4}-\d\d-\d\d$/.test(v || "") ? v : null);
const score = (d) => (Number(d.vote_count) >= 10 && Number(d.vote_average) > 0 ? Math.round(Number(d.vote_average) * 10) / 10 : null); // poucos votos: a nota não diz nada

const card = (d, type) => {
  const date = ymd(d.release_date ?? d.first_air_date);
  const title = text(d.title ?? d.name, 160);
  // `ingles`: o nome ficou igual ao original em inglês (a narração lê com a pronúncia certa)
  return { id: Number(d.id), type, title, ingles: d.original_language === "en" && text(d.original_title ?? d.original_name, 160) === title, date, year: date?.slice(0, 4) || null, poster: file(d.poster_path), backdrop: file(d.backdrop_path), rating: score(d) };
};
const cards = (body, type) => (body.results || []).filter((d) => d?.id && !d.adult && (d.media_type ? d.media_type === type || !["movie", "tv", "person"].includes(d.media_type) : true)).map((d) => card(d, type)).filter((c) => c.title && c.poster);
const pageOf = (body, type) => ({ data: cards(body, type), page: Number(body.page) || 1, pages: Math.min(Number(body.total_pages) || 1, 20) });

export async function catalog({ type, list, page = 1 }) {
  const path = LISTS[type]?.[list], genre = GENRES[type]?.[list];
  if (genre) return pageOf(await ask(`discover/${type}`, { with_genres: String(genre), sort_by: "popularity.desc", "vote_count.gte": "100", include_adult: "false", page: String(page) }, HOUR), type);
  if (!path) throw new AppError(422, "INVALID_LIST", "Esta lista não existe.");
  return pageOf(await ask(path, { page: String(page), ...(type === "movie" && ["cinema", "breve"].includes(list) ? { region: "BR" } : {}) }, HOUR), type);
}
export async function search({ type, q, page = 1 }) {
  return pageOf(await ask(`search/${type}`, { query: q, page: String(page), include_adult: "false" }, 6 * HOUR), type);
}

/** Imagens em ordem de uso: `order` diz qual idioma vem primeiro ("" = sem texto). */
const images = (list, order, max) => {
  const rank = (l) => { const i = order.indexOf(l || ""); return i < 0 ? order.length : i; };
  return (list || []).filter((i) => file(i.file_path)).sort((a, b) => rank(a.iso_639_1) - rank(b.iso_639_1) || (b.vote_average || 0) - (a.vote_average || 0)).slice(0, max)
    .map((i) => ({ file: file(i.file_path), w: Number(i.width) || 0, h: Number(i.height) || 0, lang: i.iso_639_1 || null }));
};
const withMain = (list, main) => (main && !list.some((i) => i.file === main) ? [{ file: main, w: 0, h: 0, lang: null }, ...list] : list);

const names = (list, max) => [...new Set((list || []).map((p) => text(p?.name, 40)).filter(Boolean))].slice(0, max);

export async function title({ type, id }) {
  const d = await ask(`${type}/${id}`, { append_to_response: `images,credits,${type === "tv" ? "content_ratings" : "release_dates"}`, include_image_language: "pt,en,null" }, 6 * HOUR);
  if (d.adult) throw new AppError(404, "TITLE_NOT_FOUND", "Título não disponível.");
  const br = type === "tv" ? (d.content_ratings?.results || []).find((r) => r.iso_3166_1 === "BR")?.rating
    : (d.release_dates?.results || []).find((r) => r.iso_3166_1 === "BR")?.release_dates?.map((r) => r.certification).find(Boolean);
  const age = /^(L|AL|10|12|14|16|18|A(10|12|14|16|18))$/i.test(br || "") ? String(br).toUpperCase().replace(/^A(?=\d|L)/, "") : null;
  return {
    ...card(d, type), original: text(d.original_title ?? d.original_name, 160), tagline: text(d.tagline, 140), overview: text(d.overview, 900), genres: (d.genres || []).map((g) => GENRE_PT[g.name] || text(g.name, 30)).filter(Boolean).slice(0, 4),
    minutes: type === "movie" ? Number(d.runtime) || null : null, seasons: type === "tv" ? Number(d.number_of_seasons) || null : null, age,
    // Só nomes: completam a narração quando a sinopse é curta ou não existe em português
    cast: names(d.credits?.cast, 4), directors: names(type === "tv" ? d.created_by : (d.credits?.crew || []).filter((p) => p?.job === "Director"), 2),
    backdrops: withMain(images(d.images?.backdrops, ["", "pt", "en"], 14), file(d.backdrop_path)), posters: withMain(images(d.images?.posters, ["pt", "", "en"], 14), file(d.poster_path)),
    logos: images((d.images?.logos || []).filter((l) => (Number(l.width) || 0) >= 200), ["pt", "en", ""], 6),
  };
}

/** Só os números do título em outros catálogos, para achar o artigo na Wikipédia. Nenhum texto do TMDB vai para a IA (os termos deles proíbem). */
export async function externalIds({ type, id }) { const d = await ask(`${type}/${id}/external_ids`, {}, 24 * HOUR); return { wikidata_id: d?.wikidata_id || null, imdb_id: d?.imdb_id || null }; }

/** Imagem pelo nosso servidor: usada quando o navegador não consegue pegar direto do TMDB. */
export async function image({ size, name }) {
  const img = await tmdbImage({ size, file: name });
  if (!img) throw new AppError(404, "IMAGE_NOT_FOUND", "Imagem não encontrada.");
  return img;
}
