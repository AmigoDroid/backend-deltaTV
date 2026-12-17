import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

process.env.ALLOW_PRIVATE_SOURCES = "true";
const { searchCatalog, forgetSearchCache } = await import("./msx-search.js");
const { forgetRelayCache } = await import("./msx-relay.js");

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
