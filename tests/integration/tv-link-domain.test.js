// Links "Ativar canais na TV" num domínio próprio: endereço curto, só a página do link responde por lá.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.TV_LINK_URL = "http://ativar.example.test/";
const { createApp } = await import("../../src/app.js"); const { sequelize } = await import("../../src/db/sequelize.js"); const { createTvLink } = await import("../../src/modules/whatsapp/tv-link.service.js");
const sql = async (t, r = {}) => (await sequelize.query(t, { replacements: r }))[0]; let server; let port; const HOST = "ativar.example.test";
const ask = (host, path, { method = "GET", body } = {}) => new Promise((ok, no) => { const r = http.request({ port, host: "127.0.0.1", path, method, headers: { host, ...(body ? { "content-type": "application/json", origin: `http://${host}` } : {}) } }, (x) => { let t = ""; x.on("data", (d) => { t += d; }); x.on("end", () => ok({ status: x.statusCode, text: t, type: x.headers["content-type"] || "" })); }); r.on("error", no); r.end(body && JSON.stringify(body)); });
before(async () => { server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); port = server.address().port; });
after(async () => { server?.close(); await sequelize.close(); });
test("domínio próprio", async () => {
  const [{ id: p }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind) VALUES ('Loja D', :s, now(), now() + interval '9 days', 'reseller') RETURNING id`, { s: `d-${randomUUID().slice(0, 8)}` });
  const [{ id: v }] = await sql(`INSERT INTO partner_providers (partner_id, name, base_url, status) VALUES (:p, 'DNS', 'http://dns.example.test', 'active') RETURNING id`, { p });
  const url = await createTvLink({ partnerId: p, providerId: v, phone: "1", username: "u", password: "s3nh4" }); assert.match(url, /^http:\/\/ativar\.example\.test\/[\w-]{22}$/); const path = new URL(url).pathname;
  const page = await ask(HOST, path); assert.equal(page.status, 200); assert.match(page.text, /Ler QR Code da TV/);
  assert.equal(JSON.parse((await ask(HOST, `${path}/info`)).text).store, "Loja D"); assert.match((await ask(HOST, "/ativar/leitor.js")).type, /javascript/);
  const r = await ask(HOST, path, { method: "POST", body: { mac: "AA:BB:CC:11:22:33" } }); assert.equal(r.status, 404); assert.match(r.text, /Não achei essa TV/); // passou pelo CORS e chegou à rota
  assert.match((await ask(HOST, "/")).text, /link completo/); assert.equal((await ask(HOST, "/favicon.ico")).status, 204);
  for (const x of ["/api/v1/store/apps", "/api/v1/auth/login", "/pair/resolve", "/index.html"]) { const a = await ask(HOST, x); assert.ok(a.status === 404 || /Ativar canais na TV/.test(a.text), `${x} ${a.status}`); assert.ok(!/"apps"/.test(a.text)); }
  assert.equal((await ask("api.example.test", `/ativar${path}`)).status, 200); // links antigos continuam abrindo
  assert.match((await ask("api.example.test", "/api/v1/store/apps")).text, /"apps"/);
});
