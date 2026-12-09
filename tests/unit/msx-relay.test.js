import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { buildRelayUrl, relayXtream, forgetRelayCache, RELAY_ACTIONS } from "../../src/modules/msx/msx-relay.js";
import { AppError } from "../../src/shared/errors.js";

const cred = { baseUrl: "http://painel.example:8080", username: "us er", password: "p&ss=1" };
const reply = (status, body) => { const r = Readable.from([Buffer.from(body)]); r.statusCode = status; r.resume = () => {}; return r; };

test("relay: só ações da lista fechada, com parâmetros validados e credenciais codificadas", () => {
  const u = buildRelayUrl(cred, { action: "get_vod_streams", category_id: "12", evil: "x" });
  assert.equal(u.origin, "http://painel.example:8080");
  assert.equal(u.pathname, "/player_api.php");
  assert.equal(u.searchParams.get("username"), "us er");
  assert.equal(u.searchParams.get("password"), "p&ss=1");
  assert.equal(u.searchParams.get("category_id"), "12");
  assert.equal(u.searchParams.has("evil"), false);
  for (const bad of [{}, { action: "get_account_info" }, { action: "../../etc/passwd" }, { action: ["get_series"] }])
    assert.throws(() => buildRelayUrl(cred, bad), (e) => e instanceof AppError && e.status === 400);
  for (const v of ["1;2", "a b", "x".repeat(41), ["1"], "../x"])
    assert.throws(() => buildRelayUrl(cred, { action: "get_series_info", series_id: v }), (e) => e.status === 400);
  assert.ok(RELAY_ACTIONS.has("get_live_streams") && !RELAY_ACTIONS.has("get_account_info"));
});

test("relay: devolve o JSON do painel e usa cache curto", async () => {
  forgetRelayCache(); let calls = 0;
  const fetcher = async (url) => { calls++; assert.match(url, /^http:\/\/painel\.example:8080\/player_api\.php\?/); return reply(200, '[{"category_id":"1"}]'); };
  const a = await relayXtream(cred, { action: "get_vod_categories" }, { fetcher });
  const b = await relayXtream(cred, { action: "get_vod_categories" }, { fetcher });
  assert.equal(a.toString(), '[{"category_id":"1"}]'); assert.equal(b, a); assert.equal(calls, 1);
  await relayXtream(cred, { action: "get_vod_streams", category_id: "1" }, { fetcher });
  assert.equal(calls, 2, "categoria diferente não reaproveita o cache");
});

test("relay: tenta de novo em 5xx/HTML e falha com 502 sem vazar credenciais", async () => {
  forgetRelayCache(); let n = 0;
  const flaky = async () => (++n === 1 ? reply(503, "") : reply(200, '{"ok":1}'));
  assert.equal((await relayXtream(cred, { action: "get_series_categories" }, { fetcher: flaky })).toString(), '{"ok":1}');
  forgetRelayCache();
  await assert.rejects(relayXtream(cred, { action: "get_live_categories" }, { fetcher: async () => reply(200, "<html>bloqueado</html>") }),
    (e) => e.status === 502 && !/p&ss|us er/.test(e.message));
  forgetRelayCache();
  await assert.rejects(relayXtream(cred, { action: "get_live_categories" }, { fetcher: async () => { throw new Error("ECONNRESET"); } }), (e) => e.status === 502);
});

test("relay: destino bloqueado por SSRF não é repetido nem mascarado", async () => {
  forgetRelayCache(); let n = 0;
  await assert.rejects(relayXtream(cred, { action: "get_live_categories" }, { fetcher: async () => { n++; throw new AppError(400, "URL_NOT_ALLOWED", "Destino não permitido."); } }),
    (e) => e.status === 400 && e.code === "URL_NOT_ALLOWED");
  assert.equal(n, 1);
});
