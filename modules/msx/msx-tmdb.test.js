import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { cleanTitle, yearOf, scoreEntry, tmdbDetails, tmdbSeason, forgetTmdbCache, allow } from "./msx-tmdb.js";

const reply = (status, json) => { const r = Readable.from([Buffer.from(JSON.stringify(json))]); r.statusCode = status; return r; };
const fakeFetcher = (routes, calls = []) => async (href) => {
  const u = new URL(href); calls.push(u);
  const hit = routes.find(([re]) => re.test(u.pathname));
  return hit ? reply(hit[1], hit[2]) : reply(404, {});
};
const cred = { key: "a".repeat(32) };

test("cleanTitle / yearOf limpam o nome do provedor", () => {
  assert.equal(cleanTitle("Vingadores: Ultimato [4K] (2019) DUBLADO"), "Vingadores: Ultimato");
  assert.equal(cleanTitle("- Duna 2021"), "Duna");
  assert.equal(cleanTitle("Blade Runner 2049"), "Blade Runner 2049");   // 2049 não é ano válido
  assert.equal(cleanTitle("2012"), "2012");
  assert.equal(yearOf("Duna (2021)"), "2021");
  assert.equal(yearOf("Duna 2021"), "2021");
  assert.equal(yearOf("Blade Runner 2049"), "");
});

test("scoreEntry: exato, prefixo e penalidade de ano", () => {
  const e = { title: "Duna", original_title: "Dune", release_date: "2021-09-15" };
  assert.equal(scoreEntry("Duna", "", e, "movie"), 100);
  assert.equal(scoreEntry("Dune", "2021", e, "movie"), 112);
  assert.equal(scoreEntry("Duna", "1984", e, "movie"), 60);
  assert.equal(scoreEntry("Outro Filme", "", e, "movie"), 0);
  assert.equal(scoreEntry("Dark", "", { name: "Dark", first_air_date: "2017-12-01" }, "tv"), 100);
});

test("tmdbDetails: escolhe o melhor, monta capa/banner/elenco e usa cache", async () => {
  forgetTmdbCache();
  const calls = [];
  const f = fakeFetcher([
    [/search\/movie/, 200, { results: [{ id: 1, title: "Duna: Parte Dois", original_title: "Dune: Part Two", release_date: "2024-02-27" }, { id: 2, title: "Duna", original_title: "Dune", release_date: "2021-09-15" }] }],
    [/movie\/2$/, 200, { id: 2, title: "Duna", overview: "Paul Atreides...", poster_path: "/p.jpg", backdrop_path: "/b.jpg", release_date: "2021-09-15", runtime: 155, vote_count: 9000, vote_average: 7.8123,
      recommendations: { results: [{ id: 7, title: "Duna: Parte Dois", original_title: "Dune: Part Two", release_date: "2024-02-27", poster_path: "/r1.jpg" }, { title: "", original_title: "x" }] }, similar: { results: [{ id: 7, title: "Duna: Parte Dois" }, { id: 8, title: "Blade Runner 2049", release_date: "2017-10-04" }] },
      genres: [{ name: "Ficção científica" }, { name: "Aventura" }], credits: { cast: [{ name: "Timothée Chalamet" }, { name: "Zendaya" }], crew: [{ job: "Director", name: "Denis Villeneuve" }, { job: "Writer", name: "X" }] },
      release_dates: { results: [{ iso_3166_1: "US", release_dates: [{ certification: "PG-13" }] }, { iso_3166_1: "BR", release_dates: [{ certification: "" }, { certification: "14" }] }] } }],
  ], calls);
  const d = await tmdbDetails({ kind: "movie", title: "Duna (2021) [4K]" }, { fetcher: f, cred });
  assert.equal(d.tmdbId, "2"); assert.equal(d.year, "2021"); assert.equal(d.runtime, 155); assert.equal(d.rating, "7.8");
  assert.equal(d.poster, "https://image.tmdb.org/t/p/w500/p.jpg"); assert.equal(d.backdrop, "https://image.tmdb.org/t/p/w780/b.jpg");
  assert.equal(d.director, "Denis Villeneuve"); assert.equal(d.cast, "Timothée Chalamet, Zendaya"); assert.equal(d.age, "14");
  assert.deepEqual(d.genres, ["Ficção científica", "Aventura"]);
  assert.equal(d.recs.length, 2); assert.equal(d.recs[1].title, "Blade Runner 2049"); assert.equal(d.recs[0].original, "Dune: Part Two"); assert.equal(d.recs[0].year, "2024"); assert.equal(d.recs[0].poster, "https://image.tmdb.org/t/p/w185/r1.jpg");
  assert.equal(calls.length, 2);
  await tmdbDetails({ kind: "movie", title: "Duna 2021" }, { fetcher: f, cred });
  assert.equal(calls.length, 2, "segunda consulta vem do cache");
});

test("tmdbDetails: sem correspondência confiável devolve null (e não inventa capa)", async () => {
  forgetTmdbCache();
  const f = fakeFetcher([[/search\/tv/, 200, { results: [{ id: 9, name: "Coisa Totalmente Diferente", original_name: "Other", first_air_date: "2010-01-01" }] }]]);
  assert.equal(await tmdbDetails({ kind: "series", title: "Minha Série" }, { fetcher: f, cred }), null);
});

test("tmdbDetails: série traz criação, temporadas e classificação BR", async () => {
  forgetTmdbCache();
  const f = fakeFetcher([
    [/search\/tv/, 200, { results: [{ id: 5, name: "Dark", original_name: "Dark", first_air_date: "2017-12-01" }] }],
    [/tv\/5$/, 200, { id: 5, name: "Dark", number_of_seasons: 3, number_of_episodes: 26, episode_run_time: [60], created_by: [{ name: "Baran bo Odar" }], content_ratings: { results: [{ iso_3166_1: "BR", rating: "16" }] }, first_air_date: "2017-12-01", vote_count: 10, vote_average: 8.4 }],
  ]);
  const d = await tmdbDetails({ kind: "series", title: "Dark" }, { fetcher: f, cred });
  assert.equal(d.seasons, 3); assert.equal(d.episodes, 26); assert.equal(d.runtime, 60); assert.equal(d.directorLabel, "Criação"); assert.equal(d.director, "Baran bo Odar"); assert.equal(d.age, "16");
});

test("tmdbSeason: mapa por número do episódio", async () => {
  forgetTmdbCache();
  const f = fakeFetcher([[/season\/1$/, 200, { episodes: [{ episode_number: 1, name: "Segredos", overview: "Ep 1", still_path: "/s1.jpg", runtime: 52 }, { episode_number: 2, name: "Mentiras" }] }]]);
  const m = await tmdbSeason({ id: "5", season: "1" }, { fetcher: f, cred });
  assert.equal(m[1].still, "https://image.tmdb.org/t/p/w300/s1.jpg"); assert.equal(m[2].name, "Mentiras"); assert.equal(m[2].still, "");
});

test("erros: sem credencial, 401 e limite por minuto", async () => {
  forgetTmdbCache();
  await assert.rejects(tmdbDetails({ kind: "movie", title: "Qualquer" }, { cred: null }), (e) => e.status === 503);
  await assert.rejects(tmdbDetails({ kind: "movie", title: "Outro" }, { cred, fetcher: fakeFetcher([[/./, 401, {}]]) }), (e) => e.status === 503);
  for (let i = 0; i < 90; i++) allow("x", 1000);
  assert.throws(() => allow("x", 1000), (e) => e.status === 429);
  assert.doesNotThrow(() => allow("x", 70_000));
});

test("tmdbImage: só tamanhos/arquivos conhecidos, com cache", async () => {
  forgetTmdbCache();
  let n = 0;
  const f = async () => { n++; const r = Readable.from([Buffer.from("JPEGDATA")]); r.statusCode = 200; return r; };
  const { tmdbImage } = await import("./msx-tmdb.js");
  const a = await tmdbImage({ size: "w780", file: "abc123XYZ.jpg" }, { fetcher: f });
  assert.equal(a.type, "image/jpeg"); assert.equal(a.body.toString(), "JPEGDATA");
  await tmdbImage({ size: "w780", file: "abc123XYZ.jpg" }, { fetcher: f });
  assert.equal(n, 1);
  await assert.rejects(tmdbImage({ size: "original", file: "abc123XYZ.jpg" }, { fetcher: f }), (e) => e.status === 400);
  await assert.rejects(tmdbImage({ size: "w780", file: "../etc/passwd" }, { fetcher: f }), (e) => e.status === 400);
});
