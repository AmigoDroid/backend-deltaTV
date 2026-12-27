// Revenda Pro ↔ programa local ↔ Sigma simulado, de ponta a ponta, com o Chrome de verdade. Precisa de DATABASE_URL_TEST e do Google Chrome.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.ALLOW_PRIVATE_SOURCES = "true";
const chrome = [process.env.SIGMA_TEST_CHROME, process.env.PANEL_CHROMIUM_PATH, "/usr/bin/google-chrome"].find((p) => p && existsSync(p));

/* ---------- Sigma simulado: a tela pede 20 por vez e traz mais ao rolar ---------- */
const TOKEN = "sessao-secreta-do-sigma"; const S = { session: true, all: 45, code: 200, delay: 0, writes: 0, lists: 0, from: 1 };
const PAGE = `<!doctype html><meta charset="utf-8"><body style="margin:0"><script>
const api = (p, o = {}) => fetch(p, { ...o, headers: { authorization: "Bearer " + (localStorage.t || ""), "content-type": "application/json" } }); let page = 0, busy = false, last = 1;
async function more() { if (busy || page >= last) return; busy = true; const r = await api("/api/customers?page=" + (page + 1) + "&perPage=20"); if (r.ok) { const j = await r.json(); page += 1; last = j.meta.last_page; for (const c of j.data) { const d = document.createElement("div"); d.style.height = "120px"; d.textContent = c.username; list.append(d); } } busy = false; }
async function show() { document.body.innerHTML = ""; const me = localStorage.t && (await api("/api/auth/me")).ok;
  if (!me) { location.hash = "#/sign-in"; document.body.innerHTML = '<form><input name="username"><input type="password" name="password"><button type="submit">Entrar</button></form>'; document.forms[0].onsubmit = async (e) => { e.preventDefault(); const r = await api("/api/auth/login", { method: "POST", body: JSON.stringify({ username: "a", password: e.target.password.value }) }); if (r.ok) { localStorage.t = (await r.json()).token; location.hash = "#/dashboard"; } }; return; }
  if (location.hash !== "#/customers") { document.body.innerHTML = "<h1>Dashboard</h1>"; return; } page = 0; document.body.innerHTML = '<h1>Clientes</h1><div id="list" style="height:500px;overflow:auto"></div>'; list.onscroll = () => { if (list.scrollTop + list.clientHeight > list.scrollHeight - 50) more(); }; more(); }
onhashchange = show; show();</script>`;
const sigma = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x"); const send = (st, o) => { res.writeHead(st, { "content-type": typeof o === "string" ? "text/html" : "application/json" }); res.end(typeof o === "string" ? o : JSON.stringify(o)); };
  req.resume(); req.on("end", async () => {
    if (u.pathname === "/api/auth/login") { S.session = true; return send(200, { token: TOKEN }); }
    if (u.pathname.startsWith("/api/") && (!S.session || req.headers.authorization !== `Bearer ${TOKEN}`)) return send(401, {});
    if (u.pathname === "/api/auth/me") return send(200, {});
    if (u.pathname === "/api/customers" && req.method !== "GET") { S.writes += 1; return send(200, {}); }
    if (u.pathname === "/api/customers") { S.lists += 1; if (S.delay) await sleep(S.delay); const n = Number(u.searchParams.get("page")); if (S.code !== 200 && n >= S.from) return send(S.code, {}); const rows = Array.from({ length: S.all }, (_, i) => ({ id: `C${i}`, username: `cli${i}`, password: "senha-do-cliente", whatsapp: "5585999990000", m3u_url: "http://x/get.php", name: `Cliente ${i}`, expires_at: "2030-01-10T12:00:00Z", status: i ? "ACTIVE" : "INACTIVE", is_trial: i === 1 ? "YES" : "NO", package: "Mensal", server: "A", connections: 2 }));
      return send(200, { data: rows.slice((n - 1) * 20, n * 20), meta: { current_page: n, last_page: Math.ceil(S.all / 20), total: S.all } }); }
    return send(200, PAGE);
  });
});
await new Promise((ok) => sigma.listen(0, "127.0.0.1", ok)); const P = `http://127.0.0.1:${sigma.address().port}`;
const { createApp } = await import("../../src/app.js"); const db = await import("../../src/db/models/index.js"); const { sequelize } = await import("../../src/db/sequelize.js"); const { hashPassword } = await import("../../src/shared/crypto.js");
const { setBeta } = await import("../../src/modules/features/features.service.js"); const { run } = await import("../../src/modules/revenda-pro/sigma-local/index.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0]; const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const password = "Only-for-local-tests-2026!"; const actor = { type: "system" }; const root = mkdtempSync(join(tmpdir(), "sigma-nav-")); const A = {}; const B = {}; let server; let base; const at = "/revenda-pro/panels/navegador";
const call = async (who, path, method = "GET", body) => { const r = await fetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(who.token ? { Authorization: `Bearer ${who.token}` } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const until = async (fn, ms = 25_000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error("não aconteceu a tempo"); await sleep(150); } };
const state = async () => (await call(A, at)).body.browser?.state; const ask = (id = randomUUID(), who = A) => call(who, `${at}/operacoes`, "POST", { id, kind: "clientes" });
const ended = (id) => until(async () => { const { body } = await call(A, `${at}/operacoes/${id}`); return ["done", "failed"].includes(body.status) && body; });
const said = []; let stop = false; let program = null; const profile = join(root, "p");
/** O programa local. */
const open = (invite) => { stop = false; said.length = 0; program = run({ address: P, connect: invite ? `${base}/${invite}` : "", say: (t) => said.push(t), stop: () => stop, browser: { profile, executablePath: chrome, headless: true, sandbox: false, every: 400, times: { quietMs: 1500, loginMs: 20_000 } } }); return program; };
const close = async () => { stop = true; await program; };
before(async () => {
  await sql(`DELETE FROM platform_settings WHERE key='revenda_beta'`);
  for (const [who, name] of [[A, "nav-a"], [B, "nav-b"]]) { const mail = `${name}-${randomUUID().slice(0, 8)}@example.test`;
    [{ id: who.id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, revenda_house) VALUES ('N', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid', true) RETURNING id`, { s: mail.split("@")[0] });
    await db.AdminUser.create({ name: "Ana Admin", email: mail, passwordHash: await hashPassword(password), role: "partner", partnerId: who.id }); who.mail = mail; }
  server = createApp().listen(0, "127.0.0.1"); await new Promise((ok) => server.once("listening", ok)); base = `http://127.0.0.1:${server.address().port}`;
  for (const who of [A, B]) who.token = (await call({}, "/auth/login", "POST", { email: who.mail, password, audience: "partner" })).body.accessToken;
});
after(async () => { stop = true; await program?.catch(() => {}); await sql(`DELETE FROM platform_settings WHERE key='revenda_beta'`); server?.close(); server?.closeAllConnections(); sigma.close(); sigma.closeAllConnections(); await sequelize.close(); rmSync(root, { recursive: true, force: true }); });

test("só quem tem a novidade vê; código errado ou vencido não liga", async () => {
  assert.equal((await call(A, at)).status, 403); assert.equal((await call({}, at)).status, 401);
  await setBeta(A.id, true, actor); await setBeta(B.id, true, actor);
  assert.deepEqual((await call(A, at)).body, { saved: null, browser: null, operations: [] }); assert.equal((await ask()).body.code, "SIGMA_BROWSER_OFFLINE");
  await assert.rejects(open("ABCDEFGH23"), /inválido ou vencido/);
  const { code } = (await call(A, `${at}/codigo`, "POST")).body; await sql(`UPDATE sigma_browsers SET pair_expires_at=now()-interval '1 minute' WHERE partner_id=:id`, { id: A.id }); await assert.rejects(open(code), /inválido ou vencido/);
  assert.equal((await call({ token: "x" }, `${at}/programa/sinal`, "POST", { state: "conectado" })).status, 401);
});
test("liga, a pessoa entra, consulta todos os clientes e fica registrado quem pediu", { skip: !chrome && "sem Chrome" }, async () => {
  const { code } = (await call(A, `${at}/codigo`, "POST")).body; const { openBrowser } = await import("../../src/modules/revenda-pro/sigma-local/navegador.js");
  const c = await openBrowser({ origin: P, profile, executablePath: chrome, headless: true, sandbox: false }); await c.pages()[0].goto(P); await c.pages()[0].fill('input[type="password"]', "x"); await c.pages()[0].click("button"); await c.pages()[0].waitForSelector("h1"); await c.close(); // login feito pela pessoa
  open(code); await until(async () => (await state()) === "conectado");
  const id = randomUUID(); const first = await ask(id); assert.equal(first.status, 202, JSON.stringify(first.body)); const op = await ended(id);
  assert.equal(op.status, "done", op.reason); assert.deepEqual(op.summary, { read: 45, total: 45 }); assert.equal(op.by, "Ana Admin"); assert.equal(op.result.clients.length, 45);
  assert.deepEqual(op.result.clients[1], { username: "cli1", name: "Cliente 1", until: Date.parse("2030-01-10T12:00:00Z") / 1000, status: "ACTIVE", trial: true, package: "Mensal", server: "A", screens: 2 });
  assert.doesNotMatch(JSON.stringify(op), /senha-do-cliente|99999|get\.php/);
  const saved = JSON.stringify([await sql(`SELECT * FROM sigma_browsers`), await sql(`SELECT * FROM sigma_operations`)]); assert.doesNotMatch(saved, new RegExp(`${TOKEN}|Cliente 1|${JSON.parse(readFileSync(`${profile}.json`, "utf8")).token}|${code}`));
  const logs = await sql(`SELECT action FROM audit_logs WHERE action LIKE 'sigma_browser.%' ORDER BY created_at`); assert.deepEqual(logs.map((l) => l.action).slice(-2), ["sigma_browser.connect", "sigma_browser.clientes"]);
  assert.equal(S.writes, 0);
});
test("o mesmo pedido repetido, ou dois cliques juntos, são uma consulta só; outra revenda não enxerga", { skip: !chrome && "sem Chrome" }, async () => {
  S.delay = 600; S.all = 5; S.lists = 0; const id = randomUUID(); const [a, b, c] = await Promise.all([ask(id), ask(id), ask()]);
  assert.deepEqual([a, b, c].map((r) => r.status), [202, 202, 202]); assert.equal(new Set([a, b, c].map((r) => r.body.id)).size, 1); await ended(a.body.id); assert.equal((await ask(a.body.id)).body.status, "done"); await sleep(900); assert.equal(S.lists, 1);
  assert.equal((await call(B, `${at}/operacoes/${a.body.id}`)).status, 404); assert.equal((await ask(a.body.id, B)).status, 409); S.delay = 0;
});
test("recusa do Sigma e lista incompleta não viram sucesso completo", { skip: !chrome && "sem Chrome" }, async () => {
  S.code = 500; let r = await ended((await ask()).body.id); assert.equal(r.status, "failed"); assert.match(r.reason, /HTTP 500/); assert.equal(r.result, null);
  S.from = 2; S.all = 45; r = await ended((await ask()).body.id); assert.equal(r.status, "done"); assert.deepEqual(r.summary, { read: 20, total: 45 }); assert.equal(r.result.total, 45); Object.assign(S, { code: 200, from: 1, all: 5 });
});
test("sessão caiu: avisa, pede login e depois volta a funcionar", { skip: !chrome && "sem Chrome" }, async () => {
  S.session = false; const r = await ended((await ask()).body.id); assert.equal(r.status, "failed"); assert.match(r.reason, /sessão do Sigma expirou/);
  await until(async () => (await state()) === "login"); assert.equal((await ask()).body.code, "SIGMA_BROWSER_LOGIN"); S.session = true;
  await close().catch(() => {}); await until(async () => said.length); open(); await until(async () => (await state()) === "conectado"); // reabre com a ligação guardada, sem código novo
});
test("programa fechado no meio: o pedido termina como falha", { skip: !chrome && "sem Chrome" }, async () => {
  await close(); const [b] = await sql(`SELECT id FROM sigma_browsers WHERE partner_id=:id AND revoked_at IS NULL`, { id: A.id }); const id = randomUUID();
  await sql(`INSERT INTO sigma_operations (id, partner_id, browser_id, kind, status, started_at) VALUES (:id, :p, :b, 'clientes', 'running', now())`, { id, p: A.id, b: b.id }); await sql(`UPDATE sigma_browsers SET last_seen_at=now()-interval '2 minutes' WHERE id=:id`, { id: b.id });
  const r = await ended(id); assert.equal(r.status, "failed"); assert.match(r.reason, /parou antes de responder/); assert.equal(await state(), "desligado");
  const token = JSON.parse(readFileSync(`${profile}.json`, "utf8")).token; const late = await call({ token }, `${at}/programa/operacoes/${id}`, "POST", { ok: true, parts: 0, total: 0 }); assert.equal(late.body.ignored, true); assert.equal((await call(A, `${at}/operacoes/${id}`)).body.status, "failed");
  const extra = await call({ token }, `${at}/programa/operacoes/${id}/partes`, "POST", { n: 0, clients: [{ username: "a", name: "", until: null, status: "", trial: false, package: "", server: "", screens: 1, password: "x" }] }); assert.equal(extra.status, 400);
});
test("desligar corta o programa na hora", { skip: !chrome && "sem Chrome" }, async () => {
  const p = open(); await until(async () => (await state()) === "conectado"); await call(A, at, "DELETE"); assert.equal((await p).kind, "desligado"); assert.equal(existsSync(`${profile}.json`), false); assert.equal((await call(A, at)).body.browser, null);
});
