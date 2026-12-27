// Precisa do Chromium: npx playwright-core install --with-deps --only-shell chromium
// Sigma por usuário e senha: novidade beta, ligar, captcha, listar, criar, renovar, sessão e pausa geral.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { fakeSigmaLogin } from "./fake-sigma-login.js";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.ALLOW_PRIVATE_SOURCES = "true";
process.env.PANEL_CHROMIUM_SANDBOX ||= "off"; // a única página aberta aqui é a do painel simulado
const L = fakeSigmaLogin(); const S = L.inner;
const srv = http.createServer((req, res) => { let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => { if (!L.handle(req, res, raw) && !S.handle(req, res, raw)) { res.writeHead(200, { "content-type": "text/html" }); res.end("<html></html>"); } }); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r)); const P = `http://127.0.0.1:${srv.address().port}`;
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword } = await import("../../src/shared/crypto.js");
const { renewLine } = await import("../../src/modules/revenda-pro/panel-renew.service.js");
const { setBeta, setFeature } = await import("../../src/modules/features/features.service.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0];
const sfx = randomUUID().slice(0, 8); const password = "Only-for-local-tests-2026!"; const actor = { type: "system" }; let server; let base; let token; let partnerId; let providerId; let panelId;
const call = async (path, method = "GET", body) => { const r = await fetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const msg = (r) => JSON.stringify(r.body); const at = (p = "") => `/revenda-pro/panels/${panelId}${p}`;
const cfg = (o = {}) => ({ type: "sigma_login", url: `${P}/#/sign-in`, userId: L.user, apiKey: L.pass, ...o });
const connect = (o, name = "Sigma") => call("/revenda-pro/panels", "POST", { name, config: cfg(o), providerIds: [providerId] });
const days = (iso) => Math.round((Date.parse(iso) - Date.now()) / 86400e3); const sent = (m, re) => L.calls.filter((c) => c.m === m && re.test(c.p));
before(async () => {
  await sql(`DELETE FROM platform_settings WHERE key='revenda_beta'`);
  [{ id: partnerId }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, revenda_house) VALUES ('SL', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid', true) RETURNING id`, { s: `sl-${sfx}` });
  await db.AdminUser.create({ name: "D", email: `sl-${sfx}@example.test`, passwordHash: await hashPassword(password), role: "partner", partnerId });
  [{ id: providerId }] = await sql(`INSERT INTO partner_providers (partner_id, name, base_url, status) VALUES (:partnerId, 'DNS A', 'http://dns-srva.example.test:8080', 'active') RETURNING id`, { partnerId });
  server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`;
  token = (await call("/auth/login", "POST", { email: `sl-${sfx}@example.test`, password, audience: "partner" })).body.accessToken;
});
after(async () => { await sql(`DELETE FROM platform_settings WHERE key='revenda_beta'`); server?.close(); srv.close(); await sequelize.close(); });
beforeEach(() => L.reset());

test("só quem tem a novidade vê e usa", async () => {
  assert.equal((await call("/revenda-pro/panels")).body.types.sigma_login, undefined);
  const no = await connect(); assert.equal(no.status, 403, msg(no)); assert.equal(L.logins, 0);
  await setBeta(partnerId, true, actor); const { types } = (await call("/revenda-pro/panels")).body;
  assert.equal(types.sigma_login.caps.source, "panel"); assert.deepEqual(types.sigma_login.caps.edit, ["name", "phone", "notes"]);
});

test("captcha, duas etapas e senha errada: para, explica e não insiste sozinho", async () => {
  L.mode = "captcha"; let r = await connect(); assert.equal(r.status, 422); assert.equal(r.body.code, "PANEL_CAPTCHA"); assert.equal(L.logins, 1);
  assert.doesNotMatch(JSON.stringify(L.calls[0].b), /cap/); assert.equal(L.calls[0].h["x-cap-capable"], undefined); assert.equal(L.calls.length, 1); // nem tenta resolver
  const { sigmaEndSession } = await import("../../src/modules/revenda-pro/panel-sigma-login.js"); const again = () => sigmaEndSession(cfg({ url: P }));
  L.reset(); L.mode = "widget"; await again(); r = await connect(); assert.equal(r.body.code, "PANEL_CAPTCHA", msg(r)); assert.equal(L.pages, 1); assert.equal(L.logins, 0); // verificação na tela: não clica nela
  await again();
  L.mode = "2fa"; r = await connect(); assert.equal(r.body.code, "PANEL_TWO_FACTOR");
  L.mode = ""; r = await connect({ apiKey: "errada-demais" }); assert.equal(r.body.code, "RENEW_LOGIN"); assert.doesNotMatch(msg(r), /errada-demais/);
  r = await connect({ url: `${P}/api/chatbot/abc/def` }); assert.match(msg(r), /link de teste do chatbot/);
});

test("403 antes da tela de login: diz que foi bloqueio, na hora, sem chamar de captcha", async () => {
  const { sigmaEndSession } = await import("../../src/modules/revenda-pro/panel-sigma-login.js");
  for (const [mode, said] of [["403", /servidor do Sigma recusou.*403/], ["cloudflare", /Cloudflare do Sigma pediu/]]) {
    L.reset(); L.mode = mode; await sigmaEndSession(cfg({ url: P })); const t = Date.now(); const r = await connect();
    assert.equal(r.status, 422); assert.equal(r.body.code, "PANEL_BLOCKED", msg(r)); assert.match(msg(r), said); assert.equal(L.logins, 0); assert.ok(Date.now() - t < 10_000);
  }
  await sigmaEndSession(cfg({ url: P }));
});

test("ligar, listar e criar", async () => {
  const r = await connect(); assert.equal(L.pages, 1); assert.equal(L.calls[0].b.password, L.pass); assert.equal(JSON.parse(L.calls[0].h["x-pace"]).keys.length, L.user.length + L.pass.length); // digitou tecla por tecla
  assert.equal(r.status, 201, msg(r)); panelId = r.body.id; assert.equal(r.body.check.credits, 50); assert.equal(r.body.check.dueDate, "2030-02-10"); assert.equal(r.body.check.member, true);
  const all = JSON.stringify((await call("/revenda-pro/panels")).body); assert.doesNotMatch(all, /senha-forte|sess-\d/); assert.equal(L.logins, 1);
  for (let i = 0; i < 130; i += 1) S.add({ name: `C${i}` });
  const list = await call(at("/clients")); assert.equal(list.body.clients.length, 130, msg(list).slice(0, 200)); assert.doesNotMatch(JSON.stringify(list.body.clients), /"password"|s-1\d\d/); assert.equal(list.body.options.packs.length, 4);
  const pk = await call(at("/packages")); assert.deepEqual(pk.body.packages.map((x) => x.id).sort(), ["Pk1A", "Pk1B", "Pk1X", "Pk3A"]);
  const { createOn } = await import("../../src/modules/revenda-pro/panel-adapters.js");
  const made = await createOn(cfg({ url: P }), { name: "Nova", phone: "85999990000", packageName: "Pk1A", connections: 1 }, { waits: [0] });
  const c = S.customers.at(-1); assert.equal(made.username, c.username); assert.equal(c.name, "Nova"); assert.equal(c.whatsapp, "5585999990000"); assert.equal(L.logins, 1); // uma sessão só para tudo
  const dns = await call(at("/domains"), "POST", { join: false }); assert.deepEqual(dns.body.domains.map((d) => d.host), ["meu-dns.example.test", "dns-srvb.example.test"]);
});

test("renovar: usuário exato, uma vez só, e confere o vencimento", async () => {
  const c = S.add({ username: "ana" }); S.add({ username: "ana2" }); const run = (o = {}) => renewLine(partnerId, providerId, { username: "ana", password: "x", months: 1, until: null, ...o });
  let r = await run(); assert.equal(r.status, "renewed", r.reason); assert.equal(days(c.expires_at), 35); assert.deepEqual(sent("POST", /renew$/).map((x) => x.b), [{ package_id: "Pk1A", connections: 1 }]);
  S.drop = "POST renew"; r = await run(); assert.equal(r.status, "renewed", r.reason); assert.equal(sent("POST", /renew$/).length, 2);
  S.stuck = true; r = await run(); assert.equal(r.status, "manual"); S.stuck = false;
  S.credits = 0; r = await run(); assert.equal(r.status, "failed"); assert.match(r.reason, /Insufficient credits/); S.credits = 50;
  assert.match((await run({ username: "an" })).reason, /não encontrou/);
});

test("editar, bloquear e apagar pela tela: manda a ficha inteira, sem o preço, e confere", async () => {
  const c = S.add({ username: "edu", name: "Edu", whatsapp: "5585911112222", note: "velha" }); const ref = { panelClientId: c.id, username: "edu" }; const was = { ...c };
  let r = await call(at("/clients"), "PATCH", { ...ref, patch: { name: "Eduardo", notes: "nova" } }); assert.equal(r.status, 200, msg(r)); assert.equal(c.name, "Eduardo"); assert.equal(c.note, "nova");
  const body = sent("PUT", /customers/)[0].b; assert.equal("plan_price" in body, false); assert.equal(body.package_id, was.package_id); for (const k of ["whatsapp", "plan_price", "expires_at", "password", "connections"]) assert.equal(c[k], was[k], k);
  assert.equal((await call(at("/clients"), "PATCH", { ...ref, patch: { connections: 3 } })).status, 409); assert.equal(sent("PUT", /customers/).length, 1);
  L.odd = true; r = await call(at("/clients"), "PATCH", { ...ref, patch: { name: "Edu" } }); assert.match(msg(r), /também mudou o preço/); L.odd = false;
  const block = (on) => call(at("/clients/block"), "POST", { ...ref, on, confirm: true }); r = await block(true); assert.equal(r.status, 200, msg(r)); assert.equal(c.status, "INACTIVE");
  await block(true); assert.equal(c.status, "INACTIVE"); assert.equal(sent("PUT", /toggle/).length, 1); /* já bloqueado: não inverte */ await block(false); assert.equal(c.status, "ACTIVE");
  r = await call(at("/clients/purge"), "POST", { ...ref, username: "outro", confirm: true }); assert.equal(r.status, 404); assert.equal(c.deleted_at, null);
  r = await call(at("/clients/purge"), "POST", { ...ref, confirm: true }); assert.equal(r.status, 200, msg(r)); assert.ok(c.deleted_at);
});

test("sessão caiu: entra de novo uma vez; senha trocada no Sigma: não fica tentando", async () => {
  S.add({ username: "bia" }); L.live.clear(); const run = () => renewLine(partnerId, providerId, { username: "bia", password: "x", months: 1 });
  assert.equal((await run()).status, "renewed"); assert.equal(L.logins, 1); assert.equal(sent("POST", /renew$/).length, 1);
  L.live.clear(); L.pass = "outra"; L.logins = 0; for (let i = 0; i < 4; i += 1) { const r = await run(); assert.equal(r.status, "failed"); assert.match(r.reason, /usuário e a senha/); } assert.equal(L.logins, 1);
  let r = await call(at(), "PATCH", { config: { type: "sigma_login", url: "http://localhost:1", userId: L.user } }); assert.match(msg(r), /digite a senha do painel de novo/);
  r = await call(at(), "PATCH", { config: { type: "sigma_login", userId: L.user, apiKey: "outra" } }); assert.equal(r.status, 200, msg(r)); assert.equal((await run()).status, "renewed");
});

test("desligar a novidade pausa quem já usa; o token continua disponível", async () => {
  S.add({ username: "leo" }); await setBeta(partnerId, false, actor); // saiu do beta: o que já está ligado continua
  assert.ok((await call("/revenda-pro/panels")).body.types.sigma_login); assert.equal((await call(at("/check"), "POST", {})).status, 200);
  await setFeature("sigma-login", { state: "off" }, actor); const off = await call(at("/check"), "POST", {}); assert.equal(off.body.code, "PANEL_PAUSED");
  const swap = await call(at(), "PATCH", { config: { type: "sigma", url: P, apiKey: "TOK-SIGMA" } }); assert.equal(swap.status, 200, msg(swap)); assert.equal((await call(at("/check"), "POST", {})).status, 200);
});

test("teste de integração: cada etapa, relatório sem segredos, e só mexe no painel com confirmação", async () => {
  const step = (name, o = {}) => call("/revenda-pro/panels/integration", "POST", { panelId, step: name, ...o });
  await setBeta(partnerId, false, actor); assert.equal((await step("login")).status, 403); await setBeta(partnerId, true, actor);
  await setFeature("sigma-login", { state: "beta" }, actor); let r = await call(at(), "PATCH", { config: cfg({ apiKey: "outra" }) }); assert.equal(r.status, 200, msg(r));
  const c = S.add({ username: "cliente-secreto", name: "Fulana de Tal", whatsapp: "5585988887777" }); const all = []; const go = async (name, o) => { const x = await step(name, o); assert.equal(x.status, 200, msg(x)); all.push(x.body); return x.body; };
  r = await go("login"); assert.equal(r.status, "ok", r.summary); assert.match(r.summary, /50 créditos/); assert.ok(r.calls.some((x) => x.path === "/api/auth/login" && x.status === 200 && x.sent.includes("password")));
  r = await go("clients"); assert.equal(r.status, "ok", r.summary); assert.equal(r.sample, "cliente-secreto"); delete r.sample; assert.match(r.calls[0].fields.join(" "), /data\[1\]: .*expires_at/);
  assert.match((await go("packages")).summary, /4 pacotes · períodos: 1, 3/); assert.match((await go("domains")).summary, /2 DNS/);
  const before = c.expires_at; r = await go("plan", { username: "cliente-secreto" }); assert.equal(r.status, "ok", r.summary); assert.equal(c.expires_at, before); assert.equal(sent("POST", /customers/).length, 0);
  assert.equal((await step("create")).status, 400); assert.equal((await step("renew", { username: "cliente-secreto" })).status, 400); assert.equal(sent("POST", /customers/).length, 0);
  r = await go("create", { confirm: true }); assert.equal(r.status, "ok", r.summary); assert.equal(sent("POST", /customers$/)[0].b.trial_hours, 4); assert.equal(S.credits, 50); assert.match(r.summary, /vence sozinho/);
  r = await go("renew", { username: "cliente-secreto", confirm: true }); assert.equal(r.status, "ok", r.summary); assert.equal(S.credits, 49); assert.ok(r.calls.some((x) => x.path === "/api/customers/{x}/renew" && x.sent.join() === "package_id,connections"));
  L.pass = "mudou-de-novo"; r = await go("login"); assert.equal(r.status, "fail"); assert.equal(r.code, "RENEW_LOGIN"); assert.match(r.calls.at(-1).said, /credentials/);
  assert.doesNotMatch(JSON.stringify(all), /cliente-secreto|Fulana|98888|outra|mudou-de|sess-|127\.0\.0\.1|Cst\d|"rev"|get\.php/);
  // acesso digitado e ainda não salvo: só a entrada, com o motivo no relatório
  L.mode = "captcha"; const raw = await call("/revenda-pro/panels/integration", "POST", { config: cfg(), step: "login" }); assert.equal(raw.body.code, "PANEL_CAPTCHA"); assert.deepEqual(raw.body.calls[0].refused, ["cap-token"]);
  assert.equal((await call("/revenda-pro/panels/integration", "POST", { config: cfg(), step: "clients" })).status, 422);
});
