// Gerador de banner: consultas fechadas ao TMDB, com a chave só no servidor.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.TMDB_READ_TOKEN = "chave-de-teste-que-nao-pode-vazar-0001";
const { createApp } = await import("../../src/app.js"); const db = await import("../../src/db/models/index.js"); const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword } = await import("../../src/shared/crypto.js"); const { setBeta } = await import("../../src/modules/features/features.service.js"); const banner = await import("../../src/modules/revenda-pro/banner.service.js"); const { clearTmdbCache } = await import("../../src/modules/settings/tmdb-settings.service.js");
const password = "Only-for-local-tests-2026!"; let server; let base; let beta; let comum; const real = globalThis.fetch; let pedidos = []; let responde = () => ({ results: [] });
globalThis.fetch = async (url, opts = {}) => { const u = new URL(url); if (u.hostname !== "api.themoviedb.org") return real(url, opts); pedidos.push({ path: u.pathname.slice(3), q: Object.fromEntries(u.searchParams), auth: opts.headers?.Authorization }); const r = responde(u); return r instanceof Response ? r : Response.json(r); };
const conta = async (on) => { const s = randomUUID().slice(0, 8); const [[{ id }]] = await sequelize.query(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, revenda_house) VALUES ('R', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid', true) RETURNING id`, { replacements: { s: `bn-${s}` } });
  await db.AdminUser.create({ name: "Dono", email: `bn-${s}@example.test`, passwordHash: await hashPassword(password), role: "partner", partnerId: id }); if (on) await setBeta(id, true, { type: "system" });
  const tk = (await (await real(`${base}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: `bn-${s}@example.test`, password, audience: "partner" }) })).json()).accessToken;
  return Object.assign(async (path, auth = tk) => { const r = await real(`${base}/api/v1/revenda-pro/banners${path}`, { headers: auth ? { Authorization: `Bearer ${auth}` } : {} }); return { status: r.status, body: await r.json().catch(() => null) }; }, { id, tk }); };
before(async () => { server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; beta = await conta(true); comum = await conta(false); });
after(async () => { globalThis.fetch = real; server?.close(); server?.closeAllConnections(); await sequelize.close(); });
beforeEach(() => { banner.forgetBannerCache(); clearTmdbCache(); process.env.TMDB_READ_TOKEN = "chave-de-teste-que-nao-pode-vazar-0001"; pedidos = []; responde = () => ({ results: [] }); });
const filme = (id, extra = {}) => ({ id, title: `Filme ${id}`, release_date: "2026-05-01", poster_path: `/poster${id}abc.jpg`, backdrop_path: `/fundo${id}abc.jpg`, vote_average: 8.24, vote_count: 500, ...extra });

test("catálogo: lista pronta em português, sem adulto nem título sem cartaz, e guarda na memória", async () => {
  responde = () => ({ page: 1, total_pages: 300, results: [filme(1), filme(2, { adult: true }), filme(3, { poster_path: null }), filme(4, { vote_count: 3 })] });
  const r = await beta("/catalog?type=movie&list=cinema"); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual(r.body.data.map((x) => x.id), [1, 4]); assert.equal(r.body.data[0].rating, 8.2); assert.equal(r.body.data[1].rating, null, "poucos votos: sem nota"); assert.equal(r.body.pages, 20);
  assert.equal(pedidos[0].path, "movie/now_playing"); assert.equal(pedidos[0].q.region, "BR"); assert.equal(pedidos[0].q.language, "pt-BR"); assert.match(pedidos[0].auth, /^Bearer chave/); await beta("/catalog?type=movie&list=cinema"); assert.equal(pedidos.length, 1); assert.doesNotMatch(JSON.stringify(r.body), /chave-de-teste/);
});
test("lista por gênero: usa o número do TMDB, só vale no tipo certo, e o nome do gênero sai em português", async () => {
  responde = (u) => (/movie\/5$/.test(u.pathname) ? { ...filme(5), genres: [{ name: "Thriller" }, { name: "Action & Adventure" }, { name: "Terror" }] } : { page: 1, total_pages: 9, results: [filme(5)] });
  const r = await beta("/catalog?type=movie&list=terror&page=2"); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(pedidos[0].path, "discover/movie"); assert.equal(pedidos[0].q.with_genres, "27"); assert.equal(pedidos[0].q.include_adult, "false"); assert.equal(pedidos[0].q.page, "2");
  assert.equal((await beta("/catalog?type=tv&list=terror")).status, 422, "série não tem o gênero terror no TMDB"); assert.equal(pedidos.length, 1); assert.deepEqual((await beta("/title/movie/5")).body.genres, ["Suspense", "Ação e aventura", "Terror"]);
});
test("busca e detalhes: logo em português primeiro, fundo sem texto primeiro e classificação do Brasil", async () => {
  const img = (n, iso) => ({ file_path: `/${n}xyz12.png`, iso_639_1: iso, width: 800, height: 300, vote_average: 5 });
  responde = (u) => (u.pathname.includes("search") ? { results: [filme(7, { title: undefined, name: "Série 7", release_date: undefined, first_air_date: "2025-01-02" })] } : { ...filme(7, { title: undefined, name: "Série 7" }), number_of_seasons: 3, genres: [{ name: "Drama" }], overview: "Uma  história.", content_ratings: { results: [{ iso_3166_1: "US", rating: "TV-MA" }, { iso_3166_1: "BR", rating: "16" }] },
    images: { logos: [img("logoen", "en"), img("logopt", "pt"), { ...img("mini", "pt"), width: 90 }], backdrops: [img("comtexto", "en"), img("limpo", null)], posters: [img("capaen", "en"), img("capapt", "pt")] } });
  assert.equal((await beta("/search?type=tv&q=serie")).body.data[0].title, "Série 7"); const d = (await beta("/title/tv/7")).body;
  assert.equal(d.age, "16"); assert.equal(d.seasons, 3); assert.equal(d.overview, "Uma história."); assert.deepEqual(d.logos.map((l) => l.file), ["logoptxyz12.png", "logoenxyz12.png"]); assert.deepEqual(d.backdrops.map((l) => l.file), ["fundo7abc.jpg", "limpoxyz12.png", "comtextoxyz12.png"]); assert.equal(d.posters[1].file, "capaptxyz12.png");
});
test("elenco e direção: só nomes, sem repetir", async () => {
  responde = (u) => (u.pathname.includes("/tv/") ? { ...filme(8, { title: undefined, name: "Série 8" }), created_by: [{ name: "Ana" }], credits: { cast: [{ name: "Bia", profile_path: "/x.jpg" }, { name: "Bia" }, { name: "Caio" }] } } : { ...filme(9), credits: { cast: [], crew: [{ job: "Director", name: "Davi" }, { job: "Writer", name: "Eva" }] } });
  const s = (await beta("/title/tv/8")).body; assert.deepEqual(s.cast, ["Bia", "Caio"]); assert.deepEqual(s.directors, ["Ana"]); assert.doesNotMatch(JSON.stringify(s), /profile|x\.jpg/);
  const m = (await beta("/title/movie/9")).body; assert.deepEqual(m.directors, ["Davi"]); assert.deepEqual(m.cast, []); assert.match(pedidos[0].q.append_to_response, /credits/);
});
test("entrada inválida não chega ao TMDB", async () => {
  for (const p of ["/catalog?type=movie&list=noar", "/catalog?type=person&list=alta", "/search?type=movie&q=a", "/title/movie/abc", "/title/movie/..%2Faccount", "/image/original/abcdef12.jpg", "/image/w780/..%2F..%2Fx.jpg", "/image/w780/abc.svg"]) assert.ok((await beta(p)).status >= 400, p);
  assert.equal(pedidos.length, 0);
});
test("sem chave, TMDB fora do ar e título inexistente dão aviso claro", async () => {
  responde = () => new Response("{}", { status: 500 }); let r = await beta("/catalog?type=tv&list=alta"); assert.equal(r.status, 502); assert.match(r.body.message, /não respondeu/);
  responde = () => new Response("{}", { status: 401 }); r = await beta("/catalog?type=tv&list=alta"); assert.equal(r.status, 502, "chave ruim não derruba o login da revenda"); responde = () => new Response("{}", { status: 404 }); assert.equal((await beta("/title/movie/99")).status, 404);
  delete process.env.TMDB_READ_TOKEN; clearTmdbCache(); r = await beta("/catalog?type=tv&list=populares"); assert.equal(r.status, 503); assert.match(r.body.message, /não foi configurada/);
});
test("só para quem tem a novidade e está logado", async () => { assert.equal((await comum("/catalog?type=movie&list=alta")).status, 403); assert.equal((await beta("/catalog?type=movie&list=alta", "")).status, 401); });
test("vídeo: registra quem gerou e recusa quem não tem a novidade ou manda dado estranho", async () => {
  const manda = async (quem, body) => (await real(`${base}/api/v1/revenda-pro/banners/video`, { method: "POST", headers: { Authorization: `Bearer ${quem.tk}`, "Content-Type": "application/json" }, body: JSON.stringify(body) })).status; const ok = { titulo: "Filme 5", estilo: "trailer", formato: "stories" };
  assert.equal(await manda(beta, ok), 201); assert.equal(await manda(beta, { ...ok, estilo: "../x" }), 400); assert.equal(await manda(beta, { ...ok, extra: 1 }), 400); assert.equal(await manda(comum, ok), 403);
  const [{ n }] = await sequelize.query(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'revenda.video.generate' AND entity_id = :id`, { replacements: { id: String(beta.id) }, type: "SELECT" }); assert.equal(n, 1); assert.equal(pedidos.length, 0);
});
test("narração: devolve a pronúncia, lê nome em inglês com sotaque daqui e recusa quem não tem a novidade", async () => {
  const manda = async (quem, body) => { const r = await real(`${base}/api/v1/revenda-pro/banners/fala`, { method: "POST", headers: { Authorization: `Bearer ${quem.tk}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  const r = await manda(beta, { textos: [{ texto: "Assista agora! Estrela TV." }, { texto: "Stranger Things.", ingles: true }, { texto: "O detetive Walter White some em Nova York." }] }); assert.equal(r.status, 200, JSON.stringify(r.body)); const [a, b, c] = r.body.fonemas;
  assert.match(a, /! .*tevˈe\.$/, a); assert.match(b, /^istr.*tˈiŋs\.$/, b); assert.match(c, /wˈɔʊter wˈaɪtʃy/, c); assert.ok(r.body.fonemas.every((f) => !/[θðɹɚʌ]|zuz/.test(f)), "só sons que as vozes conhecem"); assert.equal(pedidos.length, 0);
  assert.equal((await manda(beta, { textos: [] })).status, 400); assert.equal((await manda(beta, { textos: [{ texto: "x".repeat(401) }] })).status, 400); assert.equal((await manda(comum, { textos: [{ texto: "Oi" }] })).status, 403);
  responde = () => ({ results: [filme(1, { title: "Dark", original_title: "Dark", original_language: "de" }), filme(2, { title: "Matrix", original_title: "Matrix", original_language: "en" }), filme(3, { original_title: "Movie 3", original_language: "en" })] }); assert.deepEqual((await beta("/catalog?type=movie&list=alta")).body.data.map((x) => x.ingles), [false, true, false]);
});
test("vozes naturais: sem instalar, a lista vem vazia e o site usa as do aparelho; texto é preparado para a leitura", async () => {
  const { paraVoz, paraVozIngles, instalada, fechar } = await import("../../src/modules/revenda-pro/banner-voz.js"); const manda = async (quem, body) => { const r = await real(`${base}/api/v1/revenda-pro/banners/voz`, { method: "POST", headers: { Authorization: `Bearer ${quem.tk}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, tipo: r.headers.get("content-type"), body: Buffer.from(await r.arrayBuffer()) }; };
  const antes = process.env.NARRACAO_DIR; const fala = { voz: "feminina", partes: [{ texto: "Assista agora na Estrela TV." }] };
  try {
    process.env.NARRACAO_DIR = "/tmp/narracao-que-nao-existe"; assert.deepEqual((await beta("/vozes")).body.vozes, []); const r = await manda(beta, fala); assert.equal(r.status, 404); assert.equal(JSON.parse(r.body).code ?? JSON.parse(r.body).error?.code, "VOICE_NOT_INSTALLED");
    assert.equal((await comum("/vozes")).status, 403); assert.equal((await manda(comum, fala)).status, 403); assert.equal((await manda(beta, { ...fala, voz: "outra" })).status, 400); assert.equal((await manda(beta, { ...fala, velocidade: 3 })).status, 400);
  } finally { if (antes == null) delete process.env.NARRACAO_DIR; else process.env.NARRACAO_DIR = antes; }
  // Sotaque daqui: "noite" termina em "tchi" (dois sons; no som único fica fraco) e só passam sons que o modelo conhece
  const { fonemas, fonemasIngles } = await import("../../src/modules/revenda-pro/banner-fala.js"); const { SONS } = await import("../../src/modules/revenda-pro/vozes/sons.js"); const [noite] = await fonemas([{ texto: "A noite na cidade, com três ex-alunos." }]); const f = paraVoz(noite);
  assert.match(f, /nˈoɪtʃɪ/); assert.match(f, /dʒɪ/); assert.ok([...f].every((c) => c in SONS), f); const en = paraVozIngles(await fonemasIngles("The Last of Us.")); assert.match(en, /lˈæst/); assert.ok([...en].every((c) => c in SONS), en); assert.equal(await fonemasIngles("Toy Story 4."), null);
  if (instalada()) { const a = await manda(beta, fala); assert.equal(a.status, 200); assert.match(a.tipo, /octet-stream/); assert.ok(a.body.length > 48_000 && a.body.length % 2 === 0); assert.ok((await manda(beta, fala)).body.equals(a.body), "a segunda vez vem do disco"); fechar(); }
});
