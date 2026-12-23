// Renovação da linha no painel IPTV: um painel falso imita cada tipo e guarda o vencimento real de cada linha.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
process.env.RATE_LIMIT_DISABLED = "true"; process.env.ALLOW_PRIVATE_SOURCES = "true";

const DAY = 86400; const now = () => Math.floor(Date.now() / 1000);
const lines = new Map(); const calls = []; let paidRef = null; let blind = false;
const extend = (u, months) => { const l = lines.get(u); l.exp = Math.max(l.exp, now()) + months * 30 * DAY; };
const panel = http.createServer((req, res) => {
  let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
    const u = new URL(req.url, "http://x"); const p = u.pathname; const qs = u.searchParams; const send = (o, st = 200) => { res.writeHead(st, { "content-type": "application/json" }); res.end(typeof o === "string" ? o : JSON.stringify(o)); };
    const isJson = /json/.test(req.headers["content-type"] || ""); const b = raw ? (isJson ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))) : {};
    if (p === "/player_api.php") { const l = lines.get(qs.get("username")); if (blind) return send("x", 500); return send({ user_info: l ? { auth: 1, status: l.exp > now() ? "Active" : "Expired", exp_date: String(l.exp) } : { auth: 0 } }); }
    if (p.startsWith("/v1/payments")) return send(req.method === "GET" ? { id: 1, status: paidRef ? "approved" : "pending", payment_method_id: "pix", transaction_amount: 9999, external_reference: paidRef }
      : { id: Date.now(), date_of_expiration: b.date_of_expiration, point_of_interaction: { transaction_data: { qr_code: "PIX" } } });
    calls.push({ method: req.method, path: p, qs: Object.fromEntries(qs), b, auth: req.headers.authorization });
    if (p === "/CODE/") {
      if (qs.get("api_key") !== "XUIKEY") return send({ status: "STATUS_INVALID_API_KEY" });
      if (qs.get("action") === "get_lines") return send({ status: "STATUS_SUCCESS", data: [{ id: 6, username: "ana10" }, { id: 7, username: "ana1" }] });
      if (qs.get("action") === "edit_line") { if (b.id !== "7") return send({ status: "STATUS_FAILURE" }); if (b.package === "P3") extend("ana1", 3); else lines.get("ana1").exp = Number(b.exp_date); return send({ status: "STATUS_SUCCESS" }); }
    }
    if (p === "/api.php") { if (b.password !== "s-ana1") return send({ result: false, error: "NOT EXISTS" }); lines.get(b.username).exp = Number(b["user_data[exp_date]"]); return send({ result: true }); }
    if (p === "/api/webhook/customer/renew") { if (req.headers.authorization !== "Bearer TOK") return send({ message: "Unauthenticated." }, 401); if (b.packageId !== "PK1") return send({ message: "Pacote inválido" }, 422); extend(b.username, 1); return send({ data: { id: "c1", username: b.username, status: "ACTIVE" } }); }
    if (p === "/renew_client/TK") { if (b.secret !== "SEG") return send({ statusCode: 401, result: false, message: "secret inválido" }); extend(b.username, b.month); return send({ statusCode: 200, result: true, data: { username: b.username, month: b.month } }); }
    if (p === "/api/api.php") { extend(qs.get("username"), Number(qs.get("sub"))); return send([{ status: "true", messasge: "M3U renew successful." }]); }
    if (p === "/bot/renovar") { extend(b.username, b.months); return send({ replies: [{ message: "✅ Cliente renovado!" }] }); }
    if (p === "/bot/teste") return send({ replies: [{ message: "Usuário: novo99 Senha: abc123" }] });
    if (p === "/mente") return send({ success: true, message: "Renovado com sucesso" });
    if (p === "/semcredito") return send({ success: false, message: "Créditos insuficientes token=SEGREDO" });
    if (p === "/cai") { extend(qs.get("u"), 1); return req.socket.destroy(); }
    if (p === "/login") { res.writeHead(200, { "content-type": "text/html" }); return res.end("<html><body>success</body></html>"); }
    if (p === "/custom") { extend(qs.get("u"), Number(qs.get("m"))); return send("feito"); }
    send("nada", 404);
  });
});
await new Promise((r) => panel.listen(0, "127.0.0.1", r));
const P = `http://127.0.0.1:${panel.address().port}`; process.env.MP_API_BASE = P;

const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword, encryptSecret } = await import("../../src/shared/crypto.js");
const sql = async (t, r = {}) => (await sequelize.query(t, { replacements: r }))[0];
const sfx = randomUUID().slice(0, 8); const password = "Only-for-local-tests-2026!";
let server, base, token, partnerId, providerId, clientId;
const call = async (path, method = "GET", body, tk = token) => {
  const r = await fetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(tk ? { Authorization: `Bearer ${tk}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const url = () => `/revenda-pro/trial-generators/${providerId}`;
const setup = async (cfg) => { const r = await call(`${url()}/renewal`, "PUT", cfg); assert.equal(r.status, 200, JSON.stringify(r.body)); calls.length = 0; return r.body; };
const reset = (days = 5) => { lines.set("ana1", { exp: now() + days * DAY }); return lines.get("ana1").exp; };
const run = async (months = 1) => (await call(`${url()}/renewal/test`, "POST", { username: "ana1", months, confirm: true })).body;

before(async () => {
  [{ id: partnerId }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, app_renew_enabled) VALUES ('R', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid', true) RETURNING id`, { s: `pr-${sfx}` });
  await db.AdminUser.create({ name: "Dono", email: `pr-${sfx}@example.test`, passwordHash: await hashPassword(password), role: "partner", partnerId });
  await sql(`INSERT INTO whatsapp_bots (partner_id, instance_name, webhook_secret, mp_token_enc) VALUES (:p, :i, 'x', :t)`, { p: partnerId, i: `pr-${sfx}`, t: encryptSecret("T") });
  providerId = (await db.PartnerProvider.create({ partnerId, name: "DNS 1", baseUrl: P, playlistTemplate: "{base}/get.php?username={username}&password={password}", status: "active" })).id;
  const deviceId = randomUUID(); const mac = `BB:${sfx.slice(0, 2)}:${sfx.slice(2, 4)}:${sfx.slice(4, 6)}:${sfx.slice(6, 8)}:01`.toUpperCase();
  await sql(`INSERT INTO devices (id, mac, created_at, updated_at) VALUES (:d, :m, now(), now())`, { d: deviceId, m: mac });
  await sql(`INSERT INTO activations (device_id, mac, partner_id, provider_id, credentials_enc) VALUES (:d, :m, :p, :v, :c)`, { d: deviceId, m: mac, p: partnerId, v: providerId, c: encryptSecret(JSON.stringify({ username: "ana1", password: "s-ana1" })) });
  [{ id: clientId }] = await sql(`INSERT INTO reseller_clients (partner_id, mac, device_id, name, price_cents, due_date) VALUES (:p, :m, :d, 'Ana', 3500, current_date + 5) RETURNING id`, { p: partnerId, m: mac, d: deviceId });
  server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`;
  token = (await call("/auth/login", "POST", { email: `pr-${sfx}@example.test`, password, audience: "partner" }, null)).body.accessToken; assert.ok(token);
});
after(async () => { server?.close(); panel.close(); await sequelize.close(); });

const ok = [
  ["xui com pacote (revenda)", { type: "xui", url: `${P}/CODE/`, apiKey: "XUIKEY", packages: { 1: "P1", 3: "P3" } }, 3],
  ["xui por data (administrador)", { type: "xui", url: `${P}/CODE/`, apiKey: "XUIKEY", packages: {} }, 1],
  ["xtream ui antigo", { type: "xtream", url: P }, 1],
  ["sigma com token", { type: "sigma", url: P, apiKey: "TOK", userId: "U1", packages: { 1: "PK1" } }, 1],
  ["api de clientes", { type: "client_api", url: P, apiKey: "TK", secret: "SEG" }, 6],
  ["activation panel", { type: "activation", url: `${P}/api/api.php`, apiKey: "K" }, 12],
  ["link de renovação do chatbot", { type: "chatbot", url: `${P}/bot/renovar?token=abc` }, 1],
  ["personalizado com resposta desconhecida", { type: "custom", url: `${P}/custom?u={username}&m={months}` }, 1],
];
for (const [name, cfg, months] of ok) test(`renova: ${name}`, async () => {
  const exp = reset(); await setup(cfg); const r = await run(months);
  assert.equal(r.status, "renewed", JSON.stringify(r)); assert.equal(r.verified, true);
  assert.ok(lines.get("ana1").exp >= exp + (months * 30 - 2) * DAY, "somou o período ao vencimento que já havia");
});
test("chatbot: manda usuário, meses e a mensagem do bot; mantém o token do link", async () => {
  reset(); await setup({ type: "chatbot", url: `${P}/bot/renovar?token=abc`, message: "/renovar {username} {months}m" }); await run(3);
  const c = calls[0]; assert.equal(c.qs.token, "abc"); assert.equal(c.b.username, "ana1"); assert.equal(c.b.months, 3); assert.equal(c.b.query.message, "/renovar ana1 3m");
});
test("link que cria TESTE é acusado, e nunca vira 'renovado'", async () => {
  const exp = reset(); await setup({ type: "chatbot", url: `${P}/bot/teste` }); const r = await run();
  assert.equal(r.status, "failed"); assert.match(r.reason, /novo99/); assert.equal(lines.get("ana1").exp, exp);
});
test("painel diz que renovou, mas o vencimento não mudou: pede conferência", async () => {
  reset(); await setup({ type: "custom", url: `${P}/mente?u={username}` }); const r = await run(); assert.equal(r.status, "manual"); assert.match(r.reason, /continua/);
});
test("sem crédito: motivo do painel, sem vazar token", async () => {
  reset(); await setup({ type: "custom", url: `${P}/semcredito?u={username}` }); const r = await run(); assert.equal(r.status, "failed"); assert.match(r.reason, /insuficientes/); assert.doesNotMatch(r.reason, /SEGREDO/);
});
test("conexão caiu depois de renovar: a conferência no servidor mostra que renovou, com uma chamada só", async () => {
  reset(); await setup({ type: "custom", url: `${P}/cai?u={username}` }); const r = await run(); assert.equal(r.status, "renewed"); assert.equal(calls.length, 1);
});
test("página de login não conta como sucesso", async () => { reset(); await setup({ type: "custom", url: `${P}/login?u={username}` }); assert.equal((await run()).status, "failed"); });
test("servidor sem informar vencimento: vale a resposta clara do painel", async () => {
  reset(); await setup({ type: "custom", url: `${P}/mente?u={username}` }); blind = true; const a = await run(); assert.equal(a.status, "renewed"); assert.equal(a.verified, false);
  await setup({ type: "custom", url: `${P}/custom?u={username}&m={months}` }); const b = await run(); blind = false; assert.equal(b.status, "manual");
});
test("período sem pacote no Sigma: não chama o painel e explica", async () => {
  reset(); await setup({ type: "sigma", url: P, apiKey: "TOK", userId: "U1", packages: { 1: "PK1" } }); const r = await run(6); assert.equal(r.status, "manual"); assert.match(r.reason, /6 meses/); assert.equal(calls.length, 0);
});
test("dois cliques juntos: só uma renovação", async () => {
  reset(); await setup({ type: "client_api", url: P, apiKey: "TK", secret: "SEG" }); const rs = await Promise.all([run(), run()]);
  assert.equal(calls.length, 1); assert.deepEqual(rs.map((x) => x.status).sort(), ["manual", "renewed"]);
});
test("configuração: segredos não voltam, em branco mantém, e editar ou apagar o gerador de teste não apaga a renovação", async () => {
  const v = await setup({ type: "sigma", url: P, apiKey: "TOK", userId: "U1", packages: { 1: "PK1" } }); assert.doesNotMatch(JSON.stringify(v), /TOK/); assert.equal(v.saved.apiKey, true);
  await setup({ type: "sigma", userId: "U1", packages: { 1: "PK1" } }); reset(); assert.equal((await run()).status, "renewed");
  const gen = await call(url(), "PUT", { panelType: "chatbot", url: `${P}/bot/teste`, enabled: true }); assert.equal(gen.status, 200); assert.equal(gen.body.renew.type, "sigma"); assert.equal(gen.body.trialConfigured, true);
  assert.equal((await call(`${url()}/renewal`, "PUT", { type: "chatbot", url: `${P}/bot/teste` })).status, 422); // mesmo link do teste
  assert.equal((await call(url(), "DELETE")).status, 200);
  const g = (await call("/revenda-pro/trial-generators")).body; assert.equal(g.generators[0].renew.type, "sigma"); assert.equal(g.generators[0].trialConfigured, false); assert.equal(g.generators[0].enabled, false); assert.doesNotMatch(JSON.stringify(g.generators), /TOK/);
  assert.equal((await call(`${url()}/renewal`, "PUT", { type: "custom", url: `${P}/x` })).status, 422); // sem {username}
  assert.equal((await call(`${url()}/renewal/test`, "POST", { username: "ana1", months: 1 })).status, 400, "sem confirmação não renova");
});
test("prévia não chama o painel nem mostra segredo", async () => {
  reset(); await setup({ type: "client_api", url: P, apiKey: "TK9", secret: "SEGREDO1" }); const r = await call(`${url()}/renewal/preview`, "POST", { username: "ana1", months: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(calls.length, 0); assert.doesNotMatch(JSON.stringify(r.body), /SEGREDO1|TK9|s-ana1/); assert.ok(r.body.currentUntil);
});
const pay = async () => {
  const c = await call(`/revenda-pro/clients/${clientId}/app-charge`, "POST", { option: 0 }); assert.equal(c.status, 201, JSON.stringify(c.body));
  paidRef = c.body.id; const s = await call(`/revenda-pro/clients/${clientId}/app-charge/${c.body.id}`); paidRef = null; assert.equal(s.body.status, "paid");
  return { id: c.body.id, line: async () => (await sql(`SELECT line_status AS s, line_error AS e FROM whatsapp_renewals WHERE id = :id`, { id: c.body.id }))[0] };
};
test("Pix pago em Cobrar na TV renova a linha no painel, uma vez só", async () => {
  const exp = reset(); await setup({ type: "sigma", url: P, apiKey: "TOK", userId: "U1", packages: { 1: "PK1" } });
  const p = await pay(); assert.equal((await p.line()).s, "renewed"); assert.equal(calls.length, 1); assert.ok(lines.get("ana1").exp > exp + 25 * DAY);
  await call(`/revenda-pro/clients/${clientId}/app-charge/${p.id}`); assert.equal(calls.length, 1);
});
test("falhou no pagamento: Tentar de novo renova; se já renovou no painel, não gasta outro crédito", async () => {
  reset(); await setup({ type: "custom", url: `${P}/semcredito?u={username}` }); const p = await pay(); assert.equal((await p.line()).s, "failed");
  await setup({ type: "client_api", url: P, apiKey: "TK", secret: "SEG" }); lines.get("ana1").exp = now() + 200 * DAY; // renovada à mão
  const r = await call(`/revenda-pro/whatsapp/renewals/${p.id}/line-retry`, "POST", {}); assert.equal(r.body.status, "renewed", JSON.stringify(r.body)); assert.equal(calls.length, 0);
  assert.equal((await call(`/revenda-pro/whatsapp/renewals/${randomUUID()}/line-retry`, "POST", {})).status, 404);
});
test("removida a renovação, o pagamento segue valendo e avisa para renovar à mão", async () => {
  reset(); assert.equal((await call(`${url()}/renewal`, "DELETE")).status, 200); const p = await pay(); const l = await p.line(); assert.equal(l.s, "manual"); assert.match(l.e, /não está configurada/);
});
