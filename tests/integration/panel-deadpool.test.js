// Painel Deadpool: um painel falso imita os formulários, o csrf, a sessão por cookie e a situação que só inverte.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.ALLOW_PRIVATE_SOURCES = "true";

const D = { rows: [], live: new Set(), posts: [], logins: 0, mode: "", layout: "json" };
const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const tr = (c) => `<tr><td>${esc(c.name)}</td><td>${c.status === "1" ? "Ativo" : "Bloqueado"}</td><td>${D.layout === "texto" ? "" : `<button onclick="edit(${esc(JSON.stringify(c))})">Editar</button>`}
  <form method="post"><input type="hidden" name="csrf" value="CS"><input type="hidden" name="action" value="toggle_status"><input type="hidden" name="id" value="${c.id}"></form></td></tr>`;
const page = () => `<html><script>var x = "<tr><td>a</td><td>b</td></tr>";</script><form method="post"><input type="hidden" name="__list_context" value="ctx"><input type="hidden" name="csrf" value="CS"><input type="hidden" name="action" value="create">
  <select name="server_id"><option value="">Escolha</option><option value="1">Principal</option><option value="2">Reserva</option></select><select name="config_mode"><option value="outro">Outro</option><option value="auto" selected>Auto</option></select></form>
  <form method="post"><input type="hidden" name="csrf" value="CS"><input type="hidden" name="action" value="renew"><input type="hidden" name="client_id"><select name="renew_mode">${(D.modes || ["package", "custom_date"]).map((v) => `<option value="${v}">${v}</option>`).join("")}</select><input type="date" name="expiry_date"></form><table><tbody>${D.rows.map(tr).join("")}</tbody></table></html>`;
const LOGIN = '<form action="index.php"><input type="hidden" name="tema" value="dark"><input name="username"><input type="password" name="password"></form>';
const panel = http.createServer((req, res) => {
  let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
    const u = new URL(req.url, "http://x"); const b = Object.fromEntries(new URLSearchParams(raw)); const go = (to, h = {}) => { res.writeHead(302, { location: to, ...h }); res.end(); };
    const html = (t, type = "text/html") => { res.writeHead(200, { "content-type": type }); res.end(t); };
    if (u.pathname === "/") return html(LOGIN);
    if (u.pathname === "/index.php") { if (b.username !== "Rev" || b.password !== "SENHA-DP" || b.tema !== "dark") return html(LOGIN); D.logins += 1; const k = randomUUID(); D.live.add(k); return go("dashboard.php", { "set-cookie": `PHPSESSID=${k}; path=/; HttpOnly` }); }
    if (!D.live.has(/PHPSESSID=([\w-]+)/.exec(req.headers.cookie || "")?.[1])) return go("index.php");
    if (req.method === "GET") return u.searchParams.get("action") === "get_server_packages" ? html(JSON.stringify({ status: "success", packages: [{ id: 2, name: "Mensal" }, { id: 3, name: "Completo" }] }), "application/json") : html(page());
    if (b.csrf !== "CS") return go("clients.php"); D.posts.push(b); const c = D.rows.find((x) => x.id === (b.id || b.client_id));
    if (D.mode !== "mente") {
      if (b.action === "create") D.rows.unshift({ id: String(2000 + D.posts.length), name: b.name, username: "gerado1", password: "pw1", max_connections: b.max_connections, status: "1", package_id: b.package_id, package_name: b.package_name, server_id: b.server_id, expiry_date: b.expiry_date });
      if (b.action === "update") for (const k of ["name", "username", "password", "max_connections", "status", "package_id", "package_name"]) c[k] = b[k];
      if (b.action === "renew") c.expiry_date = b.expiry_date;
      if (b.action === "toggle_status") c.status = c.status === "1" ? "0" : "1";
    }
    if (D.mode === "cai") return req.socket.destroy();
    go("clients.php");
  });
});
await new Promise((r) => panel.listen(0, "127.0.0.1", r)); const P = `http://127.0.0.1:${panel.address().port}`;
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js"); const { sequelize } = await import("../../src/db/sequelize.js"); const { hashPassword } = await import("../../src/shared/crypto.js");
const { setBeta, setFeature } = await import("../../src/modules/features/features.service.js");
const { canConvert } = await import("../../src/modules/revenda-pro/panel-renew.service.js"); const { deadpoolExpiry, readClients } = await import("../../src/modules/revenda-pro/panel-deadpool.js");
const sql = async (t, r = {}) => (await sequelize.query(t, { replacements: r }))[0]; const sfx = randomUUID().slice(0, 8); const password = "Only-for-local-tests-2026!";
let server, base, token, partnerId, providerId, panelId, actor;
const call = async (path, method = "GET", body, tk = token) => { const r = await fetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(tk ? { Authorization: `Bearer ${tk}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => null) }; };
const cfg = (o = {}) => ({ type: "deadpool", url: P, userId: "Rev", apiKey: "SENHA-DP", ...o }); const at = (p = "") => `/revenda-pro/panels/${panelId}${p}`;
const add = (config) => call("/revenda-pro/panels", "POST", { name: "Dead", config, providerIds: [providerId] });
const reset = () => { Object.assign(D, { mode: "", layout: "json", posts: [], rows: [{ id: "1531", name: 'Ana "A" & Cia', username: "ana1", password: "s-ana1", max_connections: "2", status: "1", package_id: "2", package_name: "Mensal", server_id: "1", expiry_date: "2099-01-30" }] }); };
before(async () => {
  [{ id: partnerId }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, revenda_house) VALUES ('R', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid', true) RETURNING id`, { s: `dp-${sfx}` });
  const user = await db.AdminUser.create({ name: "Dono", email: `dp-${sfx}@example.test`, passwordHash: await hashPassword(password), role: "partner", partnerId }); actor = { type: "admin", id: user.id };
  providerId = (await db.PartnerProvider.create({ partnerId, name: "DNS 1", baseUrl: P, playlistTemplate: "{base}/get.php?username={username}&password={password}", status: "active" })).id;
  server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`;
  token = (await call("/auth/login", "POST", { email: `dp-${sfx}@example.test`, password, audience: "partner" }, null)).body.accessToken; assert.ok(token); reset();
});
after(async () => { server?.close(); panel.close(); await sequelize.close(); });

test("só aparece para quem tem a novidade; senha errada não salva; a senha não volta", async () => {
  await setFeature("painel-deadpool", { state: "beta" }, actor); await setBeta(partnerId, false, actor);
  assert.equal((await add(cfg())).status, 403); assert.equal((await call("/revenda-pro/panels")).body.types.deadpool, undefined); await setBeta(partnerId, true, actor);
  assert.equal((await add(cfg({ apiKey: "errada" }))).status, 422);
  const r = await add(cfg()); assert.equal(r.status, 201, JSON.stringify(r.body)); panelId = r.body.id; assert.doesNotMatch(JSON.stringify(r.body), /SENHA-DP/);
  const c = await call(at("/check"), "POST", {}); assert.equal(c.body.ok, true, JSON.stringify(c.body)); assert.equal(c.body.clients, 1);
  assert.equal((await call(at(), "PATCH", { config: { type: "deadpool", userId: "Outro" } })).status, 422);
});
test("lista sem senha e pacotes de todos os servidores", async () => {
  const r = await call(at("/clients")); assert.equal(r.status, 200, JSON.stringify(r.body)); const [c] = r.body.clients;
  assert.deepEqual([c.id, c.name, c.username, c.screens, c.until, c.blocked, c.packageId], ["1531", 'Ana "A" & Cia', "ana1", 2, "2099-01-30", false, "1:2"]); assert.doesNotMatch(JSON.stringify(r.body), /s-ana1/);
  assert.deepEqual((await call(at("/packages"))).body.packages.map((p) => p.id), ["1:2", "1:3", "2:2", "2:3"]);
});
test("cria uma vez, com os campos do painel; resposta perdida e painel que mente", async () => {
  const create = (name) => call("/revenda-pro/mac/panel-client", "POST", { panelId, name, packageName: "2:3", connections: 2, months: 1 });
  let r = await create("Beto"); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.username, "gerado1"); assert.equal(r.body.password, "pw1");
  const { expiry_date: d, ...sent } = D.posts[0]; assert.match(d, /^\d{4}-\d\d-\d\d$/); assert.equal(r.body.dueDate, d);
  assert.deepEqual(sent, { __list_context: "ctx", csrf: "CS", action: "create", name: "Beto", max_connections: "2", server_id: "2", config_mode: "auto", p2p_code: "", package_id: "3", package_name: "Completo", __list_scroll: "0" });
  reset(); D.mode = "cai"; r = await create("Caio"); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(D.posts.length, 1);
  reset(); D.mode = "mente"; r = await create("Duda"); assert.equal(r.status, 502); assert.equal(D.posts.length, 1);
});
test("edita mandando a ficha inteira e recusa pacote de outro servidor", async () => {
  reset(); const patch = (p) => call(at("/clients"), "PATCH", { panelClientId: "1531", username: "ana1", patch: p });
  const r = await patch({ connections: 3, packageName: "1:3" }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([D.rows[0].name, D.rows[0].password, D.rows[0].max_connections, D.rows[0].package_name, D.rows[0].status], ['Ana "A" & Cia', "s-ana1", "3", "Completo", "1"]);
  assert.equal((await patch({ packageName: "2:3" })).status, 422); D.rows[0].password = ""; D.posts = []; assert.equal((await patch({ name: "Nova" })).status, 502); assert.equal(D.posts.length, 0);
});
test("bloquear duas vezes não libera", async () => {
  reset(); const block = (on) => call(at("/clients/block"), "POST", { panelClientId: "1531", username: "ana1", on, confirm: true });
  for (let i = 0; i < 2; i += 1) { const r = await block(true); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(D.rows[0].status, "0"); } assert.equal(D.posts.length, 1);
  assert.equal((await block(false)).status, 200); assert.equal(D.rows[0].status, "1");
});
test("tela desconhecida: avisa e nunca grava; o acesso continua conferido", async () => {
  reset(); D.layout = "texto"; assert.equal((await call(at("/clients"))).body.code, "PANEL_LAYOUT");
  assert.equal((await call("/revenda-pro/mac/panel-client", "POST", { panelId, name: "Eva", packageName: "1:2", connections: 1, months: 1 })).status, 502); assert.equal(D.posts.length, 0);
  const c = (await call(at("/check"), "POST", {})).body; assert.equal(c.ok, true); assert.equal(c.clients, null);
});
test("renovar: soma ao que já tem, uma chamada, com o modo de data e a prova na lista", async () => {
  const { renewLine } = await import("../../src/modules/revenda-pro/panel-renew.service.js"); const run = (o = {}) => renewLine(partnerId, providerId, { username: "ana1", password: "x", months: 1, ...o });
  const day = (n) => new Date(Date.now() + n * 864e5).toLocaleDateString("en-CA", { timeZone: "America/Fortaleza" }); const set = (d) => { reset(); D.rows[0].expiry_date = d; };
  const gap = () => Math.round((Date.parse(D.rows[0].expiry_date) - Date.parse(day(0))) / 864e5);
  set(day(10)); let r = await run(); assert.equal(r.status, "renewed", JSON.stringify(r)); assert.ok(gap() >= 38 && gap() <= 41, String(gap())); assert.equal(r.panelUntil, D.rows[0].expiry_date);
  assert.deepEqual(D.posts, [{ __list_context: "ctx", csrf: "CS", action: "renew", client_id: "1531", renew_mode: "custom_date", expiry_date: D.rows[0].expiry_date, __list_scroll: "0" }]);
  set(day(-20)); await run(); assert.ok(gap() >= 28 && gap() <= 31);
  set(day(10)); D.mode = "cai"; assert.equal((await run()).status, "renewed"); assert.equal(D.posts.length, 1);
  set(day(10)); D.mode = "mente"; r = await run(); assert.equal(r.status, "manual"); assert.match(r.reason, /não mudou/); assert.equal(D.posts.length, 1);
  set(day(40)); r = await run({ retry: true, until: day(40) }); assert.equal(r.already, true); assert.equal(D.posts.length, 0);
  set(""); assert.equal((await run()).status, "manual"); assert.equal(D.posts.length, 0);
  set(day(10)); D.modes = ["plan", "credit"]; r = await run(); assert.equal(r.status, "manual"); assert.equal(D.posts.length, 0); D.modes = null;
  set(day(10)); r = await run({ username: "nada" }); assert.equal(r.status, "failed"); assert.equal(r.gone, undefined); assert.equal(D.posts.length, 0);
  assert.equal((await canConvert(partnerId, providerId, { username: "ana1", months: 1 })).ok, true);
  const p = await call(at("/renewal/preview"), "POST", { username: "ana1", months: 1 }); assert.equal(p.status, 200); assert.equal(p.body.currentUntil, day(10)); assert.equal(D.posts.length, 0);
  assert.equal((await call(at("/clients/renew"), "POST", { username: "ana1", months: 1, confirm: true })).status, 200);
});
test("lê usuário, senha e vencimento das colunas quando os botões não trazem; nunca usa 'Criado em'", () => {
  const t = (h, c) => `<table><thead><tr>${h.map((x) => `<th>${x}</th>`).join("")}</tr></thead><tbody><tr data-id="7">${c.map((x) => `<td>${x}</td>`).join("")}</tr></tbody></table>`;
  const [c] = readClients(t(["Usuário", "Senha", "Criado em", "Vencimento"], ["<b>u7</b>", "p7", "01/01/2026", "<span>30/01/2027 23:59</span> 31 dias"])); assert.deepEqual([c.username, c.password, c.until], ["u7", "p7", "30/01/2027 23:59"]);
  assert.equal(readClients(t(["Usuário", "Criado em"], ["u7", "01/01/2026"]))[0].until, undefined);
});
test("sessão guardada: reaproveita e entra de novo se o painel derrubar", async () => {
  reset(); process.env.PANEL_SESSION_MINUTES = "30"; D.logins = 0; await call(at("/clients")); await call(at("/clients")); assert.equal(D.logins, 1);
  D.live.clear(); assert.equal((await call(at("/clients"))).status, 200); assert.equal(D.logins, 2); delete process.env.PANEL_SESSION_MINUTES;
});
test("datas do painel", () => { for (const v of ["2027-01-30", "30/01/2027", "2027-01-30 23:59:59"]) assert.equal(new Date(deadpoolExpiry(v) * 1000).toISOString().slice(0, 13), "2027-01-31T02"); assert.equal(deadpoolExpiry("Sem data"), null); });
