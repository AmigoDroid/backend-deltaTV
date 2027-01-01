import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

process.env.ALLOW_PRIVATE_SOURCES = "true";
const { searchCatalog, forgetSearchCache, searchCacheStats } = await import("./msx-search.js");
const { forgetRelayCache, relayCacheStats, relayXtream } = await import("./msx-relay.js");

function panel({ failWhole = false, n = 3000 } = {}) {
  const hits = [];
  const vod = Array.from({ length: n }, (_, i) => ({ stream_id: i + 1, name: i === 7 ? "Ação Máxima (2020)" : `Filme ${i + 1} plot muito longo ${"x".repeat(200)}`, stream_icon: "http://i/x.jpg", category_id: String(1 + (i % 3)), container_extension: "mkv", rating: "7.1", plot: "y".repeat(500) }));
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x"); const a = u.searchParams.get("action"), c = u.searchParams.get("category_id");
    hits.push(a + (c ? ":" + c : ""));
    const send = (b, s = 200) => { res.statusCode = s; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(b)); };
    if (a === "get_vod_categories") return send([{ category_id: "1", category_name: "A" }, { category_id: "2", category_name: "B" }, { category_id: "3", category_name: "C" }]);
    if (a === "get_vod_streams") { if (!c && failWhole) return send({}, 500); return send(c ? vod.filter((x) => x.category_id === c) : vod); }
    send([]);
  });
  return new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok({ srv, hits, cred: { baseUrl: `http://127.0.0.1:${srv.address().port}`, username: "u", password: "p" } })));
}

test("busca no servidor: sem acento, limite, categoria e cache", async () => {
  forgetSearchCache(); forgetRelayCache();
  const { srv, hits, cred } = await panel();
  try {
    const r = await searchCatalog(cred, "movie", "acao maxima", { limit: 10 });
    assert.equal(r.length, 1); assert.equal(r[0].stream_id, 8); assert.equal(r[0].container_extension, "mkv");
    assert.equal(r[0].plot, undefined); assert.equal(r[0]._k, undefined);
    const many = await searchCatalog(cred, "movie", "filme", { limit: 25 }); assert.equal(many.length, 25);
    const cat = await searchCatalog(cred, "movie", "filme", { categoryId: "2", limit: 2000 }); assert.ok(cat.length > 900 && cat.every((x) => x.category_id === "2"));
    assert.equal(hits.filter((h) => h === "get_vod_streams").length, 1, "a lista geral é baixada uma vez só");
    assert.deepEqual(await searchCatalog(cred, "movie", "   ", {}), []);
  } finally { srv.close(); }
});

test("busca: painel que falha na lista geral cai para pasta por pasta", async () => {
  forgetSearchCache(); forgetRelayCache();
  const { srv, hits, cred } = await panel({ failWhole: true, n: 90 });
  try {
    const r = await searchCatalog(cred, "movie", "filme 5", { limit: 100 });
    assert.ok(r.length > 0);
    assert.ok(hits.some((h) => h === "get_vod_streams:1") && hits.some((h) => h === "get_vod_streams:3"));
  } finally { srv.close(); }
});

/** Provedor de mentira em que cada usuário tem o catálogo que `of(usuario)` devolver. */
async function provider(of) {
  let open = 0; const seen = { top: 0, lists: 0 };
  const srv = http.createServer((req, res) => { const u = new URL(req.url, "http://x"); const a = u.searchParams.get("action"); const list = /streams|series$/.test(a) && !a.includes("categories"); if (list) { open += 1; seen.lists += 1; seen.top = Math.max(seen.top, open); }
    setTimeout(() => { if (list) open -= 1; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(list ? of(u.searchParams.get("username")) : [])); }, list ? 15 : 0); });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok)); return { srv, seen, cred: (user) => ({ baseUrl: `http://127.0.0.1:${srv.address().port}`, username: user, password: "p" }) };
}
const movies = (n, tag = "") => Array.from({ length: n }, (_, i) => ({ stream_id: i + 1, name: `Filme ${i + 1} ${tag}`, stream_icon: "http://i/x.jpg", category_id: String(1 + (i % 3)), container_extension: "mkv", rating: "7.1" }));

test("busca: nomes com acento, emoji, outras escritas, quebra de linha e palavras em qualquer ordem", async () => {
  forgetSearchCache(); forgetRelayCache();
  const names = ["Pokémon: O Filme 🎬", "▎AÇÃO▎ Missão Impossível", "Кино Россия", "進撃の巨人", "Linha\nquebrada aqui", "", "filme o pokemon", "A B C", "missao outra"];
  const { srv, cred } = await provider(() => names.map((name, i) => ({ stream_id: i + 1, name, category_id: i % 2 ? "2" : null, category_ids: i % 2 ? undefined : [7], rating: i, container_extension: i ? "ts" : "" })));
  const ids = async (q, o) => (await searchCatalog(cred("u"), "movie", q, o)).map((x) => x.stream_id).sort();
  try {
    assert.deepEqual(await ids("filme POKEMON"), [1, 7]); assert.deepEqual(await ids("impossivel missao"), [2]); assert.deepEqual(await ids("россия"), [3]); assert.deepEqual(await ids("巨人"), [4]); assert.deepEqual(await ids("🎬"), [1]);
    assert.deepEqual(await ids("linha quebrada"), [5]); assert.deepEqual(await ids("aqui pokemon"), []); assert.deepEqual(await ids("missao", { categoryId: "2" }), [2]); assert.deepEqual(await ids("pokemon", { categoryId: "7" }), [1, 7]); assert.deepEqual(await ids("pokemon", { categoryId: "99" }), []);
    const [first] = await searchCatalog(cred("u"), "movie", "filme 🎬"); assert.deepEqual(first, { stream_id: 1, name: names[0], category_id: "7", stream_icon: "", container_extension: "mp4", rating: 0 });
  } finally { srv.close(); }
});

test("memória: catálogo igual em contas diferentes é guardado uma vez, e cada conta só vê o dela", async () => {
  forgetSearchCache(); forgetRelayCache();
  const { srv, cred } = await provider((user) => (user === "outro" ? movies(2000, "Exclusivo") : movies(2000)));
  try {
    await Promise.all(Array.from({ length: 30 }, (_, i) => searchCatalog(cred(`u${i}`), "movie", "filme 7"))); const one = searchCacheStats(); assert.equal(one.keys, 30); assert.equal(one.packs, 1);
    assert.equal((await searchCatalog(cred("outro"), "movie", "exclusivo", { limit: 5 })).length, 5); assert.equal((await searchCatalog(cred("u3"), "movie", "exclusivo")).length, 0); assert.equal(searchCacheStats().packs, 2);
  } finally { srv.close(); }
});

test("memória: no máximo 4 catálogos baixados por vez, e pedidos iguais juntos baixam um só", async () => {
  forgetSearchCache(); forgetRelayCache();
  const { srv, seen, cred } = await provider((user) => movies(50, user));
  try {
    const all = await Promise.all([...Array.from({ length: 20 }, (_, i) => searchCatalog(cred(`u${i}`), "movie", "filme")), ...Array.from({ length: 20 }, () => searchCatalog(cred("u0"), "movie", "filme"))]);
    assert.ok(all.every((x) => x.length === 50)); assert.ok(seen.top <= 4, `${seen.top} ao mesmo tempo`); assert.equal(seen.lists, 20);
  } finally { srv.close(); }
});

test("memória: respostas guardadas do catálogo respeitam o teto em MB", async () => {
  forgetRelayCache(); const big = "x".repeat(3 * 1024 * 1024); const srv = http.createServer((_q, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify([{ big }])); }); await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  try { for (let i = 0; i < 25; i += 1) await relayXtream({ baseUrl: `http://127.0.0.1:${srv.address().port}`, username: `u${i}`, password: "p" }, { action: "get_vod_streams", category_id: "1" }); const s = relayCacheStats(); assert.ok(s.bytes <= 48 * 1024 * 1024 && s.entries >= 10, JSON.stringify(s)); forgetRelayCache(); assert.deepEqual(relayCacheStats(), { entries: 0, bytes: 0 }); }
  finally { srv.close(); }
});
