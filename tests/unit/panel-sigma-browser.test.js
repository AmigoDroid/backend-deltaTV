// Saída do Chromium do Sigma: só endereço público e só com a senha do proxy. Não abre o navegador.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
process.env.ALLOW_PRIVATE_SOURCES = "false";
const { CLICK_DELAY_MS, KEY_DELAY_MS, openProxy } = await import("../../src/modules/revenda-pro/panel-sigma-browser.js");
let proxy; let inside; let hits = 0;
before(async () => { proxy = await openProxy(); inside = http.createServer((_q, r) => { hits += 1; r.end("interno"); }); await new Promise((ok) => inside.listen(0, "127.0.0.1", ok)); });
after(() => { proxy.close(); inside.close(); });
const auth = () => ({ "proxy-authorization": `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}` });
const ask = (options) => new Promise((ok) => {
  const u = new URL(proxy.server); const req = http.request({ host: u.hostname, port: u.port, ...options });
  req.on("response", (r) => { r.resume(); ok(r.statusCode); }); req.on("connect", (r, s) => { s.destroy(); ok(r.statusCode); }); req.on("error", () => ok("fechou")); req.end();
});

test("ritmo pedido: 300 ms por tecla e 5 s antes do botão", () => { assert.equal(KEY_DELAY_MS, 300); assert.equal(CLICK_DELAY_MS, 5000); });
test("sem a senha do proxy não passa", async () => {
  assert.equal(await ask({ path: "http://example.com/" }), 407); assert.equal(await ask({ method: "CONNECT", path: "example.com:443" }), 407);
});
test("a rede interna fica fora do alcance da página", async () => {
  const port = inside.address().port;
  for (const host of ["127.0.0.1", "localhost", "[::1]", "[::ffff:127.0.0.1]", "169.254.169.254", "10.0.0.5"]) {
    assert.notEqual(await ask({ path: `http://${host}:${port}/`, headers: auth() }), 200, host);
    assert.notEqual(await ask({ method: "CONNECT", path: `${host}:${port}`, headers: auth() }), 200, host);
  }
  assert.equal(hits, 0);
});
