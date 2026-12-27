// Painel Sigma pela API de Revenda oficial: conectar, listar, criar, renovar, editar, cortesia, apagar e DNS.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { fakeSigma } from "./fake-sigma.js";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.ALLOW_PRIVATE_SOURCES = "true";
const S = fakeSigma();
const srv = http.createServer((req, res) => { let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => { if (!S.handle(req, res, raw)) { res.writeHead(200, { "content-type": "text/html" }); res.end("<html></html>"); } }); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r)); const P = `http://127.0.0.1:${srv.address().port}`;
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword } = await import("../../src/shared/crypto.js");
const { renewLine } = await import("../../src/modules/revenda-pro/panel-renew.service.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0];
const sfx = randomUUID().slice(0, 8); const password = "Only-for-local-tests-2026!"; let server; let base; let token; let partnerId; let providerId; let panelId;
const call = async (path, method = "GET", body) => { const r = await fetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const msg = (r) => JSON.stringify(r.body); const at = (p = "") => `/revenda-pro/panels/${panelId}${p}`;
const sent = (m, re) => S.calls.filter((c) => c.m === m && re.test(c.p)); const days = (iso) => Math.round((Date.parse(iso) - Date.now()) / 86400e3);
before(async () => {
  [{ id: partnerId }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan) VALUES ('S', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid') RETURNING id`, { s: `sg-${sfx}` });
  await sql(`UPDATE partners SET revenda_house=true WHERE id=:partnerId`, { partnerId }); // conta própria: sem a trava de 1 painel (testada em extra-panel.test.js)
  await db.AdminUser.create({ name: "D", email: `sg-${sfx}@example.test`, passwordHash: await hashPassword(password), role: "partner", partnerId });
  [{ id: providerId }] = await sql(`INSERT INTO partner_providers (partner_id, name, base_url, status) VALUES (:partnerId, 'DNS A', 'http://dns-srva.example.test:8080', 'active') RETURNING id`, { partnerId });
  server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`;
  token = (await call("/auth/login", "POST", { email: `sg-${sfx}@example.test`, password, audience: "partner" })).body.accessToken;
});
after(async () => { server?.close(); srv.close(); await sequelize.close(); });
beforeEach(async () => {
  S.reset(); if (panelId) { S.calls = []; return; }
  const r = await call("/revenda-pro/panels", "POST", { name: "Meu Sigma", config: { type: "sigma", url: `${P}/#/dashboard`, apiKey: "TOK-SIGMA" }, providerIds: [providerId] });
  assert.equal(r.status, 201, msg(r)); panelId = r.body.id; S.calls = [];
});

test("conectar: confere o token na hora e nunca devolve o segredo", async () => {
  const bad = await call("/revenda-pro/panels", "POST", { name: "Xis", config: { type: "sigma", url: P, apiKey: "ERRADO" } }); assert.equal(bad.status, 422); assert.match(msg(bad), /não aceitou o token/);
  S.scopes = ["me.read"]; const no = await call("/revenda-pro/panels", "POST", { name: "Xis2", config: { type: "sigma", url: P, apiKey: "TOK-SIGMA" } }); assert.equal(no.status, 422); assert.match(msg(no), /customers\.read/);
  S.scopes = null; S.forbid = "ip_not_allowed"; const ip = await call("/revenda-pro/panels", "POST", { name: "Xis3", config: { type: "sigma", url: P, apiKey: "TOK-SIGMA" } }); assert.match(msg(ip), /IP da VPS/); S.forbid = "";
  const { body } = await call("/revenda-pro/panels"); assert.equal(body.panels.length, 1); const [p] = body.panels; assert.doesNotMatch(JSON.stringify(body), /TOK-SIGMA/);
  assert.equal(p.legacy, false); assert.equal(p.caps.source, "panel"); assert.equal(p.caps.period, "package");
  const c = await call(at("/check"), "POST", {}); assert.equal(c.body.credits, 50); assert.equal(c.body.dueCents, 15000); assert.equal(c.body.member, true); assert.ok(c.body.apiUntil); assert.equal(c.body.clients, 0);
  const moved = await call(at(), "PATCH", { config: { type: "sigma", url: "http://localhost:1" } }); assert.equal(moved.status, 422); assert.match(msg(moved), /cole o token de novo/);
});

test("lista: lê todas as páginas, sem senha, e espera quando o Sigma pede", async () => {
  for (let i = 0; i < 230; i += 1) S.add({ name: `Cliente ${i}` });
  S.add({ username: "teste1", package_id: "PkTA" }); S.add({ username: "parado", status: "INACTIVE" }); S.add({ username: "apagado", deleted_at: new Date().toISOString() }); S.limit = 1;
  const r = await call(at("/clients")); assert.equal(r.status, 200, msg(r).slice(0, 300)); assert.equal(r.body.clients.length, 232);
  assert.doesNotMatch(JSON.stringify(r.body), /s-1\d\d|password|get\.php/); const by = (u) => r.body.clients.find((c) => c.username === u);
  assert.equal(by("teste1").trial, true); assert.equal(by("parado").blocked, true); assert.equal(by("teste1").priceCents, null); assert.equal(r.body.options.packs.length, 4);
});

test("renovar: uma vez só, no pacote certo, e confere o vencimento", async () => {
  const c = S.add({ username: "ana" }); const run = (o = {}) => renewLine(partnerId, providerId, { username: "ana", password: "x", months: 1, until: null, ...o });
  let r = await run(); assert.equal(r.status, "renewed", r.reason); assert.deepEqual(sent("POST", /renew$/).map((x) => x.b), [{}]); assert.equal(days(c.expires_at), 35); assert.equal(S.credits, 49);
  r = await run({ months: 3 }); assert.equal(r.status, "renewed", r.reason); assert.deepEqual(sent("POST", /renew$/)[1].b, { package_id: "Pk3A" }); // 90 dias = 3 meses
  // o atual é de 3 meses e há dois de 1 mês: fica com o do mesmo tipo (sem adulto)
  r = await run(); assert.equal(r.status, "renewed", r.reason); assert.deepEqual(sent("POST", /renew$/)[2].b, { package_id: "Pk1A" });
  r = await run({ months: 6 }); assert.equal(r.status, "manual"); assert.match(r.reason, /não há pacote de 6 meses/); assert.equal(sent("POST", /renew$/).length, 3);
  r = await run({ until: new Date(Date.parse(c.expires_at)).toISOString().slice(0, 10), retry: true }); assert.equal(r.already, true); assert.equal(sent("POST", /renew$/).length, 3);
  assert.match((await renewLine(partnerId, providerId, { username: "ninguem", password: "x", months: 1 })).reason, /não encontrou/);
});

test("renovar: sem resposta não repete; relê e só avisa quando não dá para confirmar", async () => {
  S.add({ username: "bia" }); const run = () => renewLine(partnerId, providerId, { username: "bia", password: "x", months: 1 });
  S.drop = "POST renew"; let r = await run(); assert.equal(r.status, "renewed", r.reason); assert.equal(sent("POST", /renew$/).length, 1);
  S.stuck = true; r = await run(); assert.equal(r.status, "manual"); assert.match(r.reason, /vencimento continua/); assert.equal(sent("POST", /renew$/).length, 2); S.stuck = false;
  S.credits = 0; r = await run(); assert.equal(r.status, "failed"); assert.match(r.reason, /Insufficient credits/); S.credits = 50;
  S.scopes = ["customers.read", "packages.read"]; r = await run(); assert.equal(r.status, "failed"); assert.match(r.reason, /customers\.renew/); S.scopes = null;
  S.add({ username: "bia" }); r = await run(); assert.notEqual(r.status, "renewed"); assert.match(r.reason, /mais de um/);
});

test("teste vira cliente oficial no pacote do mesmo servidor", async () => {
  const c = S.add({ username: "tt", package_id: "PkTA" }); const p = await call(at("/renewal/preview"), "POST", { username: "tt", months: 3 }); assert.equal(p.status, 200, msg(p)); assert.match(p.body.body, /Trimestral/); assert.equal(p.body.trial, true);
  const r = await call(at("/clients/renew"), "POST", { username: "tt", months: 1, packageId: "Pk1X", confirm: true }); assert.equal(r.status, 200, msg(r)); assert.equal(c.package_id, "Pk1X"); assert.equal(c.is_trial, "NO");
  const w = await call(at("/clients/renew"), "POST", { username: "tt", months: 1, packageId: "Pk1B", confirm: true }); assert.equal(w.status, 502); assert.match(msg(w), /não existe no servidor/);
});

test("criar cliente: pacote, telas e acesso; sem resposta não cria duas vezes", async () => {
  const pk = await call(at("/packages")); assert.deepEqual(pk.body.packages.map((p) => p.id).sort(), ["Pk1A", "Pk1B", "Pk1X", "Pk3A"]); assert.ok(pk.body.packages.some((p) => p.name === "Completo (Servidor B)")); assert.equal(pk.body.screens, true);
  const make = (o = {}) => call("/revenda-pro/mac/panel-client", "POST", { panelId, name: "Caio", phone: "(85) 98888-7777", packageName: "Pk1A", connections: 2, months: 1, ...o });
  let r = await make(); assert.equal(r.status, 200, msg(r)); const c = S.customers[0]; assert.equal(r.body.username, c.username); assert.equal(r.body.password, c.password); assert.equal(c.connections, 2); assert.equal(c.server_id, "SrvA"); assert.equal(c.whatsapp, "5585988887777"); assert.equal(days(c.expires_at), 30);
  assert.equal("plan_price" in sent("POST", /customers$/)[0].b, false);
  S.drop = "POST customers"; r = await make({ name: "Duda" }); assert.equal(r.status, 200, msg(r)); assert.equal(S.customers.length, 2); assert.equal(sent("POST", /customers$/).length, 2);
  S.credits = 0; r = await make({ name: "Eva" }); assert.equal(r.status, 502); assert.match(msg(r), /Insufficient credits/); assert.equal(S.customers.length, 2);
});

test("editar, cortesia, sincronizar, acesso e apagar", async () => {
  const c = S.add({ username: "leo", name: "Leo", note: "x" }); const ref = { panelClientId: c.id, username: "leo" }; const patch = (p) => call(at("/clients"), "PATCH", { ...ref, patch: p });
  let r = await patch({ name: "Leonardo", notes: "", phone: "85 97777-6666" }); assert.equal(r.status, 200, msg(r)); assert.deepEqual([c.name, c.note, c.whatsapp], ["Leonardo", null, "5585977776666"]);
  r = await patch({ packageName: "Pk1X", connections: 3 }); assert.equal(r.status, 200, msg(r)); assert.deepEqual([c.package_id, c.connections], ["Pk1X", 3]);
  r = await patch({ packageName: "Pk1B" }); assert.equal(r.status, 422); assert.equal((await patch({ until: "2031-01-01" })).status, 409);
  S.scopes = ["customers.read", "customers.update"]; r = await patch({ name: "Leo", connections: 1 }); assert.match(msg(r), /Mudei os dados, mas não as telas/); assert.equal(c.connections, 3); S.scopes = null;
  r = await call(at("/clients/courtesy"), "POST", { ...ref, days: 3, confirm: true }); assert.equal(r.status, 200, msg(r)); assert.equal(days(c.expires_at), 8);
  assert.equal((await call(at("/clients/resync"), "POST", ref)).status, 200);
  r = await call(at("/clients/access"), "POST", ref); assert.deepEqual(r.body, { username: "leo", password: c.password, dns: "http://dns-srva.example.test:8080" });
  assert.equal((await call(at("/clients/purge"), "POST", { panelClientId: c.id, username: "outro", confirm: true })).status, 404); assert.equal(c.deleted_at, null);
  r = await call(at("/clients/purge"), "POST", { ...ref, confirm: true }); assert.equal(r.status, 200, msg(r)); assert.ok(c.deleted_at);
  assert.equal((await call(at("/clients/trash"), "POST", { ...ref, confirm: true })).status, 409);
});

test("DNS do Sigma: reconhece o cadastrado e sugere os outros com o endereço completo", async () => {
  const r = await call(at("/domains"), "POST", { join: true }); assert.equal(r.status, 200, msg(r)); const [a, b] = r.body.domains;
  assert.equal(a.host, "dns-srva.example.test"); assert.equal(a.dns[0].here, true); assert.equal(b.name, "Servidor B"); assert.equal(b.suggested, "http://dns-srvb.example.test");
});

test("teste de integração pelo token: cria um teste sem gastar crédito e já apaga", async () => {
  const { setBeta } = await import("../../src/modules/features/features.service.js"); await setBeta(partnerId, true, { type: "system" });
  const r = await call("/revenda-pro/panels/integration", "POST", { panelId, step: "create", confirm: true }); assert.equal(r.body.status, "ok", msg(r)); assert.match(r.body.summary, /já apagou/);
  assert.equal(S.credits, 50); assert.ok(S.customers.at(-1).deleted_at); await setBeta(partnerId, false, { type: "system" });
});
