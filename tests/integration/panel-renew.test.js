// Renovação da linha no painel IPTV: um painel falso imita cada tipo e guarda o vencimento real de cada linha.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
process.env.RATE_LIMIT_DISABLED = "true"; process.env.ALLOW_PRIVATE_SOURCES = "true";

const DAY = 86400; const now = () => Math.floor(Date.now() / 1000);
const lines = new Map(); const calls = []; let paidRef = null; let blind = false; let slow = 0; // ms que o painel demora a responder
const br = (sec) => new Date((sec - 3 * 3600) * 1000).toISOString().slice(0, 19).replace("T", " ");
const xui = { rows: [], mode: "" };
const xuiRow = (days, more = {}) => { Object.assign(xui, { mode: "", plain: false, brackets: false, wipe: false }); xui.rows = [{ id: "6", username: "ana10", password: "z", exp_date: now() + 9 * DAY, enabled: "1", admin_enabled: "1", is_trial: "0", bouquet: "[1]", allowed_outputs: "[1]", package_id: "P1" },
  { id: "7", username: "ana1", password: "s-ana1", exp_date: now() + days * DAY, enabled: "1", admin_enabled: "1", is_trial: "0", max_connections: "3", active_connections: 1, reseller_notes: "Ana - (98) 9", admin_notes: "", bouquet: "[1,2,5]", allowed_outputs: "[1,2]", package_id: "P1", ...more }]; return xui.rows[1]; };
const neey = { user: { id: 20, username: "Rev", billing_type: "mensalista", credits: 500, is_special_admin: false }, rows: [], trash: [], applied: [], domains: [], open: 0, logins: 0, live: new Set(), mode: "" };
const extend = (u, months) => { const l = lines.get(u); l.exp = Math.max(l.exp, now()) + months * 30 * DAY; };
const panel = http.createServer((req, res) => {
  let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
    const u = new URL(req.url, "http://x"); const p = u.pathname; const qs = u.searchParams; const send = (o, st = 200) => { res.writeHead(st, { "content-type": "application/json" }); res.end(typeof o === "string" ? o : JSON.stringify(o)); };
    const isJson = /json/.test(req.headers["content-type"] || ""); const b = raw ? (isJson ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))) : {};
    if (p === "/player_api.php") { const l = lines.get(qs.get("username")); if (blind) return send("x", 500); return send({ user_info: l ? { auth: 1, status: l.exp > now() ? "Active" : "Expired", exp_date: String(l.exp) } : { auth: 0 } }); }
    if (p.startsWith("/v1/payments")) return send(req.method === "GET" ? { id: 1, status: paidRef ? "approved" : "pending", payment_method_id: "pix", transaction_amount: 9999, external_reference: paidRef }
      : { id: Date.now(), date_of_expiration: b.date_of_expiration, point_of_interaction: { transaction_data: { qr_code: "PIX" } } });
    calls.push({ method: req.method, path: p, qs: Object.fromEntries(qs), b, auth: req.headers.authorization });
    if (p === "/" && neey.home) { res.writeHead(200, { "content-type": "text/html" }); return res.end(neey.home); }
    if (p === "/api/login" && neey.home) { if (neey.block) { res.writeHead(403); return res.end("<html>"); } return neey.json ? send({ message: "Not Found" }, 404) : (res.writeHead(200), res.end("<!doctype html><html></html>")); }
    if (p === "/api/login") { if (b.username !== "Rev" || b.password !== "SENHA-NEEY") return send({ success: false, message: "Credenciais inválidas" }, 401); neey.open += 1; neey.logins += 1; neey.live = new Set(neey.single ? [] : neey.live); neey.live.add(`SESSAO-${neey.logins}`); return send({ success: true, session_token: `SESSAO-${neey.logins}`, user: neey.user }); }
    if (["/api/logout", "/api/clients", "/api/clients/max_screens", "/api/resellers", "/api/vod/bouquets", "/api/update_package", "/api/client_dns", "/api/license_status", "/api/system/domains", "/api/clients/trash", "/api/clients/trash/permanent_delete", "/api/delete_client", "/api/activate_trial", "/api/update_client"].includes(p)) {
      if (neey.dropOn === p) { neey.dropOn = null; neey.live.clear(); neey.open = 0; }
      const tk = String(req.headers.authorization || "").slice(7);
      if (!neey.live.has(tk) || req.headers.cookie !== `gp_session=${tk}`) return neey.mute && p === "/api/clients" ? send([]) : send({ success: false, message: "Não autorizado" }, 401);
      if (neey.mode === "simples" && /max_screens|resellers|vod|client_dns/.test(p)) return send("x", 500);
      if (p === "/api/system/domains") return send({ panel_domain: "x", dns_domains: neey.domains, dns_rotation: true, is_master: false });
      if (p === "/api/clients/max_screens") return send({ success: true, value: 5 }); if (p === "/api/client_dns") return send({ success: true, domain: "dns.neey.top", rotation: true });
      if (p === "/api/vod/bouquets") return send({ bouquets: [{ key: "all", name: "🌐 Todos os Bouquets" }, { key: "principal", name: "📦 PRINCIPAL" }, { key: "alternativo", name: "📦 ALTERNATIVO" }] });
      if (p === "/api/license_status") return send({ active: true, hwid: "HW-SEGREDO", expires_at: neey.license || 1893456000 });
      if (p === "/api/resellers") return send([{ id: 77, due_date: "2030-01-01" }, { id: 20, email: "SEGREDO@x", pix_key: "CHAVEPIX", credits: 500, billing_type: neey.user.billing_type, price_per_active_client: 2, due_date: "2027-01-10", clients_count: 5, is_overdue: false, is_blocked: false, has_access: true }]);
      if (p === "/api/update_package") { neey.applied.push(b); return neey.mode === "sempacote" ? send({ success: false }, 500) : send({ success: true, message: `Plano alterado para ${b.package}` }); }
      if (p === "/api/logout") { neey.open -= 1; neey.live.delete(tk); return send({ success: true }); }
      if (p === "/api/clients/trash") return neey.mode === "semlixo" ? send("x", 500) : send({ success: true, total: neey.trash.length, items: neey.trash });
      if (p === "/api/clients") return send(neey.rows);
      if (neey.mode !== "recusa" && neey.mode !== "mente" && p === "/api/delete_client") { const i = neey.rows.findIndex((r) => r.id === b.id); neey.trash.push({ ...neey.rows.splice(i, 1)[0], status: "trash", days_remaining: 90 }); return neey.mode === "cai" ? req.socket.destroy() : send({ success: true }); }
      if (neey.mode !== "recusa" && neey.mode !== "mente" && p === "/api/clients/trash/permanent_delete") { neey.trash = neey.trash.filter((r) => (b.empty_trash ? r.reseller_id !== b.reseller_id : r.id !== b.id)); return send({ success: true }); }
      if (b.vod_package === "principal") b.vod_package = "vod_01"; // o painel guarda assim
      let row = neey.rows.find((r) => r.id === b.id);
      if (neey.noEdit && b.from_edit_modal) return send({ success: false, message: "Erro" }, 500);
      if (neey.mode === "recusa") return send({ success: false, message: "Sem permissão" }, 403);
      if (neey.mode === "mente") return send({ success: true, message: "Cliente salvo com sucesso" });
      if (!row) { row = { ...b, deleted_at: null }; neey.rows.push(row); if (neey.mode !== "semtv") lines.set(b.username, { exp: now() + 30 * DAY }); if (neey.mode === "cai") return req.socket.destroy(); res.writeHead(200); return res.end(); }
      if (p === "/api/activate_trial") Object.assign(row, { is_trial: 0, expiresAt: br(now() + b.days * DAY) });
      else Object.assign(row, Object.fromEntries(Object.entries(b).filter(([k]) => k in row)));
      if (neey.mode === "cai") return req.socket.destroy();
      return send({ success: true, message: "ok", expiresAt: row.expiresAt });
    }
    if (p === "/CODE/" || p === "/ADM/") { // XUI.one: chave de revenda e chave de administrador
      const admin = p === "/ADM/"; const a = qs.get("action"); const many = new URLSearchParams(raw); const ok = (data) => send({ status: "STATUS_SUCCESS", data }); const bad = (status) => send({ status });
      if (qs.get("api_key") !== "XUIKEY") return bad("STATUS_INVALID_API_KEY");
      const packs = [{ id: "P1", package_name: "Mensal", is_official: "1", is_trial: "0", official_duration: "1", official_duration_in: "months", official_credits: "1", bouquets: "[1,2]", output_formats: "[1,2,3]" },
        { id: "P3", package_name: "Trimestral", is_official: "1", is_trial: "0", official_duration: "3", official_duration_in: "months", official_credits: "3", bouquets: "[1,2]" }, { id: "PT", package_name: "Teste", is_official: "0", is_trial: "1", trial_duration: "6" }];
      if (a === "packages") return admin ? bad("STATUS_INVALID_REQUEST") : send(packs); if (a === "get_packages") return admin ? send(packs) : bad("STATUS_INVALID_REQUEST");
      if (a === "user_info") return ok({ id: "3", username: "dono", credits: "12" });
      const get = (r) => ({ ...r, exp_date: r.exp_date == null ? null : String(r.exp_date) });
      if (a === "get_lines") { const from = Number(qs.get("start")) || 0; const rows = [...xui.rows]; return send({ status: "STATUS_SUCCESS", data: rows.slice(from, from + 50).map(get), recordsTotal: String(rows.length), recordsFiltered: String(rows.length) }); }
      const l = xui.rows.find((r) => r.id === (b.id || qs.get("id")));
      if (a === "get_line") return l ? ok(get(l)) : bad("STATUS_FAILURE");
      const date = (v) => (/^\d{4}-\d\d-\d\d/.test(v || "") && !(xui.plain && v.length > 10) ? Math.floor(Date.parse(v.length > 10 ? v.replace(" ", "T").replace(" ", "") : `${v}T23:59:59-03:00`) / 1000) : NaN);
      const picks = () => (xui.brackets ? many.getAll("bouquets_selected[]").map(Number) : JSON.parse(b.bouquets_selected || "[]"));
      if (xui.mode === "recusa" && a !== "get_line") return bad("STATUS_INSUFFICIENT_CREDITS");
      if (a === "create_line") {
        if (admin && Number.isNaN(date(b.exp_date))) return bad("STATUS_INVALID_DATE");
        const pk = packs.find((x) => x.id === b.package); const r = { id: String(900 + xui.rows.length), username: b.username, password: b.password, package_id: b.package, is_trial: admin || b.trial === "0" ? "0" : "1", enabled: "1", admin_enabled: "1", max_connections: b.max_connections || "1", active_connections: 0,
          reseller_notes: b.reseller_notes || "", admin_notes: "", bouquet: JSON.stringify(admin ? picks() : [1, 2]), allowed_outputs: "[1,2,3]", exp_date: admin ? date(b.exp_date) : now() + Number(pk.official_duration) * 30 * DAY };
        xui.rows.push(r); lines.set(r.username, { exp: r.exp_date }); return ok(get(r));
      }
      if (!l) return bad("STATUS_FAILURE");
      if (a === "edit_line") {
        if (!admin && b.package) { const pk = packs.find((x) => x.id === b.package); if (!pk) return bad("STATUS_INVALID_PACKAGE"); l.exp_date = Math.max(l.exp_date, now()) + Number(pk.official_duration) * 30 * DAY; l.package_id = b.package; }
        else { // o painel grava a ficha inteira: o que não veio é apagado
          if (b.exp_date && Number.isNaN(date(b.exp_date))) return bad("STATUS_INVALID_DATE");
          l.exp_date = b.exp_date ? date(b.exp_date) : null; l.bouquet = JSON.stringify(picks()); l.allowed_outputs = JSON.stringify(many.getAll("access_output[]").map(Number)); for (const k of ["max_connections", "admin_notes", "reseller_notes", "username", "password"]) l[k] = b[k] ?? "";
        }
        if (xui.wipe) l.bouquet = "[]";
        if (lines.has(l.username)) lines.get(l.username).exp = l.exp_date; return ok(get(l));
      }
      if (a === "delete_line") { xui.rows = xui.rows.filter((r) => r !== l); return send({ status: "STATUS_SUCCESS" }); }
      if (a === "disable_line" || a === "enable_line") { l.enabled = a === "enable_line" ? "1" : "0"; return send({ status: "STATUS_SUCCESS" }); }
    }
    if (p === "/api.php" && qs.get("sub") === "create") { const u = b["user_data[username]"]; if (!JSON.parse(b["user_data[bouquet]"]).length) return send({ result: false, error: "PARAMETER ERROR" }); lines.set(u, { exp: Number(b["user_data[exp_date]"]) }); return send({ result: true, created_id: 9, username: u, password: b["user_data[password]"] }); }
    if (p === "/api.php") { if (b.password !== "s-ana1") return send({ result: false, error: "NOT EXISTS" }); lines.get(b.username).exp = Number(b["user_data[exp_date]"]); return send({ result: true }); }
    if (p === "/api/webhook/customer/renew") { if (req.headers.authorization !== "Bearer TOK") return send({ message: "Unauthenticated." }, 401); if (b.packageId !== "PK1") return send({ message: "Pacote inválido" }, 422); extend(b.username, 1); return send({ data: { id: "c1", username: b.username, status: "ACTIVE" } }); }
    if (p === "/renew_client/TK") { if (b.secret !== "SEG") return send({ statusCode: 401, result: false, message: "secret inválido" }); extend(b.username, b.month); return void setTimeout(() => send({ statusCode: 200, result: true, data: { username: b.username, month: b.month } }), slow); }
    if (p === "/api/api.php" && qs.get("action") !== "renew") { if (qs.get("api_key") !== "K") return send([{ status: "false", message: "wrong api key" }]); const a = qs.get("action"); if (a === "bouquet") return send([{ id: "7", name: "Brasil" }]); if (a === "reseller") return send([{ status: "true", username: "r", credits: "40" }]);
      if (a === "new") { lines.set("actnovo", { exp: now() + Number(qs.get("sub")) * 30 * DAY }); return send([{ status: "true", user_id: "5", message: "ok", url: "http://x.tv/get.php?username=actnovo&password=pp123456&type=m3u" }]); } }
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
const { hashPassword, encryptSecret, decryptSecret } = await import("../../src/shared/crypto.js");
const sql = async (t, r = {}) => (await sequelize.query(t, { replacements: r }))[0];
const sfx = randomUUID().slice(0, 8); const password = "Only-for-local-tests-2026!";
let server, base, token, partnerId, providerId, clientId, panelId = null;
const call = async (path, method = "GET", body, tk = token) => {
  const r = await fetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(tk ? { Authorization: `Bearer ${tk}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const url = () => `/revenda-pro/trial-generators/${providerId}`;
const pn = () => `/revenda-pro/panels/${panelId}`;
const save = (config) => (panelId ? call(pn(), "PATCH", { config }) : call("/revenda-pro/panels", "POST", { name: "Meu painel", config, providerIds: [providerId] }));
const setup = async (cfg) => { const r = await save(cfg); assert.ok(r.status < 300, JSON.stringify(r.body)); panelId = r.body.id; calls.length = 0; return r.body; };
const reset = (days = 5) => { xuiRow(days); lines.set("ana1", { exp: now() + days * DAY }); return lines.get("ana1").exp; };
const run = async (months = 1) => (await call(`${pn()}/renewal/test`, "POST", { username: "ana1", months, confirm: true })).body;

before(async () => {
  [{ id: partnerId }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, app_renew_enabled) VALUES ('R', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid', true) RETURNING id`, { s: `pr-${sfx}` });
  await sql(`UPDATE partners SET revenda_house=true WHERE id=:partnerId`, { partnerId }); // conta própria: sem a trava de 1 painel (testada em extra-panel.test.js)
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
  ["xui sem pacote configurado: descobre pelo período", { type: "xui", url: `${P}/CODE`, apiKey: "XUIKEY", packages: {} }, 3],
  ["xui por data (administrador)", { type: "xui", url: `${P}/ADM/`, apiKey: "XUIKEY", packages: {} }, 1],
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
  reset(); await setup({ type: "client_api", url: P, apiKey: "TK", secret: "SEG" }); slow = 400; const rs = await Promise.all([run(), run()]); slow = 0; // painel lento: os dois pedidos se cruzam sempre
  assert.equal(calls.length, 1); assert.deepEqual(rs.map((x) => x.status).sort(), ["manual", "renewed"]);
});
test("configuração: segredos não voltam, em branco mantém, e editar ou apagar o gerador de teste não apaga a renovação", async () => {
  const v = await setup({ type: "sigma", url: P, apiKey: "TOK", userId: "U1", packages: { 1: "PK1" } }); assert.doesNotMatch(JSON.stringify(v), /TOK/); assert.equal(v.saved.apiKey, true);
  await setup({ type: "sigma", userId: "U1", packages: { 1: "PK1" } }); reset(); assert.equal((await run()).status, "renewed");
  const gen = await call(url(), "PUT", { panelType: "chatbot", url: `${P}/bot/teste`, enabled: true }); assert.equal(gen.status, 200); assert.equal(gen.body.trialConfigured, true);
  assert.equal((await save({ type: "chatbot", url: `${P}/bot/teste` })).status, 422); // mesmo link do teste
  assert.equal((await call(url(), "DELETE")).status, 200);
  const g = (await call("/revenda-pro/panels")).body; assert.equal(g.panels.length, 1); assert.equal(g.panels[0].type, "sigma"); assert.deepEqual(g.panels[0].dns.map((d) => d.id), [providerId]); assert.doesNotMatch(JSON.stringify(g.panels), /TOK/);
  assert.equal((await save({ type: "custom", url: `${P}/x` })).status, 422); // sem {username}
  assert.equal((await call(`${pn()}/renewal/test`, "POST", { username: "ana1", months: 1 })).status, 400, "sem confirmação não renova");
});
test("prévia não chama o painel nem mostra segredo", async () => {
  reset(); await setup({ type: "client_api", url: P, apiKey: "TK9", secret: "SEGREDO1" }); const r = await call(`${pn()}/renewal/preview`, "POST", { username: "ana1", months: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(calls.length, 0); assert.doesNotMatch(JSON.stringify(r.body), /SEGREDO1|TK9|s-ana1/); assert.ok(r.body.currentUntil);
});
const pay = async () => {
  const c = await call(`/revenda-pro/clients/${clientId}/app-charge`, "POST", { option: 0 }); assert.equal(c.status, 201, JSON.stringify(c.body));
  paidRef = c.body.id; const s = await call(`/revenda-pro/clients/${clientId}/app-charge/${c.body.id}`); paidRef = null; assert.equal(s.body.status, "paid");
  return { id: c.body.id, line: async () => (await sql(`SELECT line_status AS s, line_error AS e FROM whatsapp_renewals WHERE id = :id`, { id: c.body.id }))[0] };
};
/* ---------- Neey Imports: usuário e senha do próprio painel ---------- */
const NEEY = { type: "neey", url: P, userId: "Rev", apiKey: "SENHA-NEEY" };
const neeyRow = (days, more = {}) => { neey.mode = ""; neey.open = 0; neey.trash = []; neey.applied = []; neey.user.billing_type = "mensalista";
  neey.rows = [{ id: "CLI-9", name: "Outro", username: "ana10", password: "x", package: "P", expiresAt: "2027-01-15", deleted_at: null, is_trial: 0 },
    { id: "CLI-1", name: "Ana", username: "ana1", password: "s-ana1", connections: 3, whatsapp: "(98) 9", expiresAt: br(now() + days * DAY), vod_package: "vod_01", stream_token: "tk", status: "active", package: "COMPLETO S/ ADULTOS", price: 0, custom_price: 30,
      reseller_id: 20, reseller_name: "Rev", notes: "nota", is_trial: 0, plan_ids: "", deleted_at: null, ...more }]; return neey.rows[1]; };
const left = () => (Date.parse(`${neey.rows[1].expiresAt.replace(" ", "T")}-03:00`) / 1000 - now()) / DAY;
const news = () => posts().filter((c) => !c.b.from_edit_modal); // cadastros novos (sem contar a gravação que aplica o pacote)
const posts = () => calls.filter((c) => /activate_trial|update_client/.test(c.path));
test("neey: cliente em dia soma ao que já tem, muda só o vencimento e sai do painel", async () => {
  const row = { ...neeyRow(10) }; await setup(NEEY); const r = await run(); assert.equal(r.status, "renewed", JSON.stringify(r)); assert.equal(r.verified, true);
  assert.ok(left() > 37 && left() < 42, String(left())); assert.deepEqual(posts().map((c) => c.path), ["/api/update_client"]); assert.equal(neey.open, 0);
  assert.deepEqual({ ...neey.rows[1], expiresAt: 0, plan_ids: 0 }, { ...row, expiresAt: 0, plan_ids: 0 }); assert.equal(neey.rows[0].expiresAt, "2027-01-15");
  const sent = posts()[0].b; assert.equal(sent.is_special_admin, false); assert.deepEqual(sent.plan_ids, []); assert.equal(sent.caller_user, "Rev"); assert.equal(sent.custom_price, 30); assert.equal(sent.from_edit_modal, true); assert.equal(sent.stream_token, "tk");
});
test("neey: teste e vencido usam a rota de renovação", async () => {
  for (const [days, trial] of [[0.1, 1], [-20, 0]]) { neeyRow(days, { is_trial: trial }); await setup(NEEY); assert.equal((await run()).status, "renewed"); assert.ok(left() > 27); assert.equal(posts()[0].path, "/api/activate_trial"); assert.equal(posts()[0].b.days, 30); assert.equal(neey.rows[1].is_trial, 0); }
});
test("neey: vencido por 12 meses chega à data cheia", async () => { neeyRow(-3); await setup(NEEY); assert.equal((await run(12)).status, "renewed"); assert.ok(left() > 363, String(left())); });
test("neey: conta por crédito em dia não é editada", async () => {
  neeyRow(10); neey.user.billing_type = "creditos"; await setup(NEEY); const r = await run(); assert.equal(r.status, "manual"); assert.match(r.reason, /crédito/); assert.equal(posts().length, 0);
});
test("neey: senha errada, usuário fora da lista, recusa, mentira e queda de conexão", async () => {
  neeyRow(10); await setup({ ...NEEY, apiKey: "ERRADA-1" }); let r = await run(); assert.equal(r.status, "failed"); assert.match(r.reason, /usuário e a senha/); assert.doesNotMatch(JSON.stringify(r), /ERRADA-1/);
  await setup(NEEY); neey.rows.pop(); r = await run(); assert.equal(r.status, "failed"); assert.match(r.reason, /Não achei/); assert.equal(neey.open, 0);
  neeyRow(10); neey.mode = "recusa"; r = await run(); assert.equal(r.status, "failed"); assert.match(r.reason, /Sem permissão/); assert.equal(neey.open, 0);
  neeyRow(10); neey.mode = "mente"; r = await run(); assert.equal(r.status, "manual"); assert.match(r.reason, /não mudou/);
  neeyRow(10); neey.mode = "cai"; calls.length = 0; r = await run(); assert.equal(r.status, "renewed"); assert.equal(posts().length, 1);
});
test("neey: senha não volta, não segue para outro endereço ou usuário, e a prévia só consulta", async () => {
  neeyRow(10); const v = await setup(NEEY); assert.doesNotMatch(JSON.stringify(v), /SENHA-NEEY/); assert.equal(v.userId, "Rev");
  assert.equal((await save({ type: "neey", userId: "Rev", url: "https://example.com" })).status, 422);
  assert.equal((await save({ type: "neey", userId: "Outro" })).status, 422);
  await setup({ type: "neey", userId: "Rev" });
  const p = await call(`${pn()}/renewal/preview`, "POST", { username: "ana1", months: 1 }); assert.equal(p.status, 200, JSON.stringify(p.body)); assert.equal(p.body.login, true); assert.ok(p.body.currentUntil); assert.equal(posts().length, 0); assert.equal(neey.open, 0);
});
const newTv = async () => { const m = `CC:${randomUUID().slice(0, 8).match(/../g).join(":")}:02`.toUpperCase(); await sql(`INSERT INTO devices (id, mac, created_at, updated_at) VALUES (:d, :m, now(), now())`, { d: randomUUID(), m }); return m; };
const create = (mac, more = {}) => call("/revenda-pro/mac/panel-client", "POST", { mac, providerId, name: "Fulano", phone: "(98) 98888-7777", packageName: "P", connections: 2, months: 3, priceCents: 3500, ...more });
test("neey: cria cliente (não teste), ativa a TV e cadastra a ficha com o mesmo vencimento", async () => {
  neeyRow(10); await setup(NEEY); const pk = await call(`${pn()}/packages`); assert.deepEqual(pk.body.packages.map((x) => x.id).sort(), ["COMPLETO C/ ADULTOS", "COMPLETO S/ ADULTOS", "P"]); assert.equal(pk.body.maxScreens, 5); assert.deepEqual(pk.body.vods.map((v) => v.name), ["Todos os Bouquets", "PRINCIPAL", "ALTERNATIVO"]);
  const mac = await newTv(); assert.equal((await create(mac)).status, 409, "sem código do DNS não cria"); assert.equal(news().length, 0);
  await sql(`INSERT INTO partner_codes (partner_id, provider_id, code, status) VALUES (:p, :v, :c, 'active')`, { p: partnerId, v: providerId, c: `T${sfx.slice(0, 5)}`.toUpperCase() });
  assert.equal((await create(mac, { packageName: "INVENTADO" })).status, 422); assert.equal((await create("CC:00:00:00:00:99")).status, 404); assert.equal(news().length, 0);
  const r = await create(mac); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.ok, true, JSON.stringify(r.body)); assert.equal(r.body.clientError, null); assert.equal(neey.open, 0);
  assert.equal(news().length, 1); const b = news()[0].b; assert.equal(b.is_trial, 0); assert.equal(b.is_special_admin, 0); assert.equal(b.custom_price, 35); assert.equal(b.connections, 2); assert.match(b.id, /^CLI-\d{13}$/); assert.match(b.expiresAt, /^\d{4}-\d\d-\d\d$/); assert.equal(b.expiresAt, r.body.dueDate);
  const [c] = await sql(`SELECT name, due_date::text AS due, price_cents AS price FROM reseller_clients WHERE partner_id = :p AND trim(mac) = :m`, { p: partnerId, m: mac }); assert.deepEqual(c, { name: "Fulano", due: r.body.dueDate, price: 3500 });
  assert.equal((await create(mac)).status, 409, "TV já ativa não cria outro"); assert.equal(news().length, 1); assert.equal(neey.rows.length, 3);
});
test("neey: lista os clientes do painel com a TV de cada um e a lixeira, sem senha nem token", async () => {
  neeyRow(10); await setup(NEEY); neey.trash = [{ id: "CLI-T", name: "Velho", username: "velho1", password: "S-LIXO", expiresAt: "2026-12-22 13:40:38", status: "trash", is_trial: 1, days_remaining: 90, stream_token: "tk" }];
  const r = await call(`${pn()}/clients`); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.doesNotMatch(JSON.stringify(r.body), /s-ana1|S-LIXO|"tk"|password|token/);
  const ana = r.body.clients.find((c) => c.username === "ana1"); assert.equal(ana.tvs.length, 1); assert.equal(ana.tvs[0].client, "Ana"); assert.equal(r.body.clients.find((c) => c.username === "ana10").tvs.length, 0);
  assert.equal(r.body.trash[0].daysLeft, 90); assert.equal(posts().length, 0); assert.equal(neey.open, 0);
  neey.mode = "semlixo"; const s = await call(`${pn()}/clients`); assert.equal(s.status, 200); assert.equal(s.body.trash, null);
  neeyRow(10); neey.trash = [neey.rows.pop()]; const t = await run(); assert.equal(t.status, "failed"); assert.match(t.reason, /lixeira/); assert.equal(posts().length, 0);
});
test("neey: põe numa TV um cliente que já existe; vencido ou desconhecido não ativa", async () => {
  neeyRow(10, { username: "beto1", id: "CLI-B", name: "Beto", password: "s-beto", whatsapp: "123" }); await setup(NEEY); lines.set("beto1", { exp: now() + 10 * DAY });
  const act = (mac, id) => call("/revenda-pro/mac/panel-activate", "POST", { mac, providerId, panelClientId: id }); const mac = await newTv();
  assert.equal((await act(mac, "NADA")).status, 404); neey.rows[1].expiresAt = "2026-01-01 23:59:59"; assert.equal((await act(mac, "CLI-B")).status, 409);
  neeyRow(10, { username: "beto1", id: "CLI-B", name: "Beto", password: "s-beto", whatsapp: "123" }); const r = await act(mac, "CLI-B"); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.clientError, null); assert.doesNotMatch(JSON.stringify(r.body), /s-beto/); assert.equal(posts().length, 0);
  const [c] = await sql(`SELECT name, due_date::text AS due, price_cents AS price FROM reseller_clients WHERE partner_id = :p AND trim(mac) = :m`, { p: partnerId, m: mac }); assert.deepEqual(c, { name: "Beto", due: r.body.dueDate, price: 3000 });
  assert.equal((await act(mac, "CLI-B")).status, 409);
});
test("neey: apagar vai para a lixeira; definitivo só de quem já está nela, com id e usuário conferidos", async () => {
  neeyRow(10); await setup(NEEY); const del = (path, id, username, confirm = true) => call(`${pn()}/clients/${path}`, "POST", { panelClientId: id, username, ...(confirm ? { confirm } : {}) });
  const dels = () => calls.filter((c) => /delete/.test(c.path));
  assert.equal((await del("trash", "CLI-1", "ana1", false)).status, 400); assert.equal((await del("trash", "CLI-1", "ana10")).status, 404); assert.equal((await del("purge", "CLI-1", "ana1")).status, 404, "definitivo não alcança cliente ativo"); assert.equal(dels().length, 0);
  neey.mode = "recusa"; assert.equal((await del("trash", "CLI-1", "ana1")).status, 502); neey.mode = "mente"; const m = await del("trash", "CLI-1", "ana1"); assert.equal(m.status, 502); assert.match(JSON.stringify(m.body), /confirmou/);
  neey.mode = "cai"; calls.length = 0; assert.equal((await del("trash", "CLI-1", "ana1")).status, 200); assert.equal(dels().length, 1); assert.equal(dels()[0].b.permanent, false); assert.equal(dels()[0].b.is_special_admin, false); assert.equal(neey.rows.length, 1); assert.equal(neey.trash.length, 1);
  neey.mode = "semlixo"; assert.equal((await del("purge", "CLI-1", "ana1")).status, 502); assert.equal(neey.trash.length, 1);
  neey.mode = ""; assert.equal((await del("purge", "CLI-1", "ana1")).status, 200); assert.equal(neey.trash.length, 0); assert.equal(neey.rows.length, 1); assert.equal(neey.open, 0);
  const [{ n }] = await sql(`SELECT count(*)::int AS n FROM activations WHERE partner_id = :p AND provider_id = :v AND status = 'active'`, { p: partnerId, v: providerId }); assert.ok(n >= 1, "a TV do DeltaTV não é mexida");
});
test("neey: esvaziar a lixeira é uma chamada só, da própria conta, e só com o que a tela mostrou", async () => {
  neeyRow(10); await setup(NEEY); const T = (id, reseller_id = 20) => ({ id, name: id, username: `u-${id}`, password: "x", expiresAt: "2026-12-22 13:40:38", is_trial: 1, reseller_id });
  const empty = (ids, more = { confirm: true }) => call(`${pn()}/clients/empty-trash`, "POST", { ids, ...more }); const dels = () => calls.filter((c) => /delete/.test(c.path));
  neey.trash = [T("A"), T("B")]; assert.equal((await empty(["A", "B"], {})).status, 400); assert.equal((await empty(["A"])).status, 409); assert.equal((await empty(["A", "C"])).status, 409);
  neey.trash.push(T("C", 99)); assert.equal((await empty(["A", "B", "C"])).status, 409, "cliente de outra conta na lista"); neey.trash.pop();
  neey.mode = "semlixo"; assert.equal((await empty(["A", "B"])).status, 502); assert.equal(dels().length, 0);
  neey.mode = "mente"; assert.equal((await empty(["A", "B"])).status, 502); neey.mode = ""; calls.length = 0;
  const r = await empty(["A", "B"]); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.deleted, 2); assert.equal(dels().length, 1); assert.deepEqual(dels()[0].b, { empty_trash: true, reseller_id: 20 }); assert.equal(neey.rows.length, 2); assert.equal(neey.trash.length, 0); assert.equal(neey.open, 0);
});
test("neey: editar manda a ficha inteira, muda só o pedido e leva o vencimento para a ficha do DeltaTV", async () => {
  const row = { ...neeyRow(10, { is_trial: 1, status: "active" }) }; await setup(NEEY); const patch = (p, more = {}) => call(`${pn()}/clients`, "PATCH", { panelClientId: "CLI-1", username: "ana1", patch: p, ...more });
  let r = await patch({ name: "Ana Maria", notes: "vip" }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual({ ...neey.rows[1], plan_ids: 0 }, { ...row, name: "Ana Maria", notes: "vip", plan_ids: 0 }, "teste, data e o resto intactos");
  const day = new Date(Date.now() + 40 * DAY * 1000).toISOString().slice(0, 10); r = await patch({ until: day, connections: 4, packageName: "P", priceCents: 4000 }, { syncCard: true }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.until, day); assert.equal(r.body.cards, 1);
  assert.equal(neey.rows[1].connections, 4); assert.equal(neey.rows[1].custom_price, 40); const [c] = await sql(`SELECT due_date::text AS due FROM reseller_clients WHERE id = :id`, { id: clientId }); assert.equal(c.due, day);
  calls.length = 0; assert.equal((await patch({})).status, 400); assert.equal((await patch({ packageName: "INVENTADO" })).status, 422); assert.equal((await patch({ until: "2026-01-01" })).status, 422);
  assert.equal((await call(`${pn()}/clients`, "PATCH", { panelClientId: "CLI-9", username: "ana1", patch: { name: "XX" } })).status, 404); assert.equal(posts().length, 0);
  neey.mode = "mente"; assert.equal((await patch({ name: "Outra" })).status, 502); neey.mode = "recusa"; assert.equal((await patch({ name: "Outra" })).status, 502); neey.mode = ""; neey.user.billing_type = "creditos"; calls.length = 0;
  assert.equal((await patch({ connections: 9 })).status, 409); assert.equal(posts().length, 0); assert.equal((await patch({ name: "Só nome" })).status, 200); assert.equal(neey.open, 0);
});
test("neey: renovar pela tela, ver o acesso e criar sem TV", async () => {
  neeyRow(10); await setup(NEEY); let r = await call(`${pn()}/clients/renew`, "POST", { username: "ana1", months: 1, syncCard: true, confirm: true }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(left() > 37); assert.equal(posts().length, 1);
  assert.equal((await sql(`SELECT due_date::text AS due FROM reseller_clients WHERE id = :id`, { id: clientId }))[0].due, r.body.until);
  assert.equal((await call(`${pn()}/clients/renew`, "POST", { username: "ana1", months: 1 })).status, 400); neey.mode = "mente"; assert.equal((await call(`${pn()}/clients/renew`, "POST", { username: "ana1", months: 1, confirm: true })).status, 502); neey.mode = "";
  r = await call(`${pn()}/clients/access`, "POST", { panelClientId: "CLI-1", username: "ana1" }); assert.deepEqual(r.body, { username: "ana1", password: "s-ana1", dns: "dns.neey.top" }); assert.equal((await call(`${pn()}/clients/access`, "POST", { panelClientId: "CLI-1", username: "ana10" })).status, 404);
  assert.doesNotMatch(JSON.stringify(await sql(`SELECT metadata FROM audit_logs WHERE action LIKE 'panel_client.%'`)), /s-ana1/);
  calls.length = 0; const rs = await Promise.all([create(null), create(null)]); assert.deepEqual(rs.map((x) => x.status).sort(), [200, 409]); assert.equal(news().length, 1); const ok1 = rs.find((x) => x.status === 200).body; assert.ok(ok1.ok && ok1.username && ok1.password && ok1.mac === null); assert.equal(neey.rows.length, 3);
});
test("painéis: vários painéis com seus DNS, mover, tirar, conferir login e isolamento entre revendas", async () => {
  neeyRow(10); await setup(NEEY); const second = (await db.PartnerProvider.create({ partnerId, name: "DNS 2", baseUrl: `${P}/b`, playlistTemplate: "{base}/x", status: "active" })).id;
  assert.equal((await call("/revenda-pro/panels", "POST", { name: "Sem acesso" })).status, 400);
  let r = await call("/revenda-pro/panels", "POST", { name: "Outro painel", config: { type: "client_api", url: P, apiKey: "TK", secret: "SEG" }, providerIds: [second] }); assert.equal(r.status, 201, JSON.stringify(r.body)); const other = r.body.id; assert.doesNotMatch(JSON.stringify(r.body), /"TK"|"SEG"/);
  const list = async () => Object.fromEntries((await call("/revenda-pro/panels")).body.panels.map((p) => [p.name, p.dns.map((d) => d.name)])); assert.deepEqual(await list(), { "Meu painel": ["DNS 1"], "Outro painel": ["DNS 2"] });
  assert.equal((await call(`/revenda-pro/providers/${second}/panel`, "PUT", { panelId })).status, 200); assert.deepEqual(await list(), { "Meu painel": ["DNS 1", "DNS 2"], "Outro painel": [] });
  r = await call(`${pn()}/clients`); assert.equal(r.body.clients.find((c) => c.username === "ana1").tvs.length, 1); assert.equal((await create(await newTv(), { panelId, providerId: undefined })).status, 422, "com dois DNS, precisa escolher");
  assert.equal((await call(pn(), "PATCH", { name: "Neey da loja" })).body.name, "Neey da loja"); assert.equal((await run()).status, "renewed", "mudar o nome não mexe no acesso");
  r = await call(`${pn()}/check`, "POST", {}); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.clients, 2); assert.equal(neey.open, 0);
  assert.equal((await call(`/revenda-pro/providers/${second}/panel`, "PUT", { panelId: null })).status, 200); assert.equal((await call(pn(), "PATCH", { providerIds: [randomUUID()] })).status, 404);
  const [{ id: alien }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan) VALUES ('Z', :s, now(), now() + interval '9 days', 'reseller', 'master', 'paid') RETURNING id`, { s: `z-${sfx}` });
  const [{ id: foreign }] = await sql(`INSERT INTO iptv_panels (partner_id, name, type, config_enc) VALUES (:a, 'Alheio', 'neey', :c) RETURNING id`, { a: alien, c: encryptSecret(JSON.stringify(NEEY)) });
  for (const [m, path, b] of [["PATCH", "", { name: "Meu agora" }], ["DELETE", ""], ["POST", "/check", {}], ["GET", "/clients"], ["POST", "/clients/access", { panelClientId: "CLI-1", username: "ana1" }]]) assert.equal((await call(`/revenda-pro/panels/${foreign}${path}`, m, b)).status, 404, m + path);
  assert.equal((await call(`/revenda-pro/providers/${second}/panel`, "PUT", { panelId: foreign })).status, 404); assert.equal((await call(`/revenda-pro/panels/${other}`, "DELETE")).status, 200);
  await sql(`UPDATE partner_providers SET deleted_at = now() WHERE id = :id`, { id: second });
});
test("painéis: configuração antiga, salva por DNS, renova como estava e vira painel sozinha, uma vez só", async () => {
  await call(pn(), "DELETE"); panelId = null; const mk = async (name) => (await db.PartnerProvider.create({ partnerId, name, baseUrl: `${P}/c`, playlistTemplate: "{base}/x", status: "active" })).id; const b = await mk("DNS B");
  const legacy = (id, more = {}) => sql(`INSERT INTO trial_generators (partner_id, provider_id, panel_type, config_enc, enabled) VALUES (:p, :v, 'custom', :c, false)`, { p: partnerId, v: id, c: encryptSecret(JSON.stringify({ url: "", renew: { type: "neey", url: P, userId: "Rev", apiKey: "SENHA-NEEY" }, ...more })) });
  await legacy(providerId); await legacy(b, { url: `${P}/bot/teste` }); neeyRow(5); const p = await pay(); assert.equal((await p.line()).s, "renewed", "antes de virar painel, o Pix renova igual");
  const [x, y] = await Promise.all([call("/revenda-pro/panels"), call("/revenda-pro/panels")]); const all = (await call("/revenda-pro/panels")).body.panels; assert.equal(x.status, 200); assert.equal(y.status, 200); assert.equal(all.length, 1, JSON.stringify(all)); assert.equal(all[0].name, "Neey Imports"); assert.equal(all[0].dns.length, 2); panelId = all[0].id;
  const gens = (await call("/revenda-pro/trial-generators")).body.generators; assert.equal(gens.length, 1, "o gerador de teste do DNS B continua"); assert.equal(gens[0].providerId, b);
  neeyRow(5); assert.equal((await run()).status, "renewed"); await call(`/revenda-pro/providers/${providerId}/panel`, "PUT", { panelId: null }); assert.equal((await call("/revenda-pro/panels")).body.panels[0].dns.length, 1, "tirado do painel, não volta sozinho");
  await call(`/revenda-pro/providers/${providerId}/panel`, "PUT", { panelId }); await call(`/revenda-pro/providers/${b}/panel`, "PUT", { panelId: null }); await call(`/revenda-pro/trial-generators/${b}`, "DELETE"); await sql(`UPDATE partner_providers SET deleted_at = now() WHERE id = :b`, { b });
});
test("neey: pacote aplicado como na tela do painel, limite de telas, filmes, mensalidade e falha dos complementos", async () => {
  neeyRow(10); await setup(NEEY); const mk = (more) => create(null, { panelId, providerId: undefined, ...more }); const upd = (patch) => call(`${pn()}/clients`, "PATCH", { panelClientId: "CLI-1", username: "ana1", patch });
  let r = await mk({ packageName: "COMPLETO C/ ADULTOS", vodPackage: "alternativo" }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.warning, null); const made = neey.rows.at(-1); assert.deepEqual(neey.applied, [{ id: made.id, package: "COMPLETO C/ ADULTOS", bouquet: "[1]" }]); assert.equal(made.vod_package, "alternativo");
  neey.applied = []; r = await mk({ packageName: "COMPLETO S/ ADULTOS", name: "Família" }); assert.equal(r.status, 200); assert.equal(r.body.warning, null, "salvo como na tela de edição e conferido na lista"); assert.equal(posts().at(-1).b.from_edit_modal, true); assert.equal(posts().at(-1).b.package, "COMPLETO S/ ADULTOS"); assert.equal(neey.applied.length, 0, "número de canais nunca é adivinhado"); assert.equal(neey.rows.at(-1).vod_package, "vod_01"); assert.equal(neey.rows.at(-1).package, "COMPLETO S/ ADULTOS"); assert.equal(neey.rows.at(-1).name, "Família");
  calls.length = 0; assert.equal((await mk({ connections: 6 })).status, 422); assert.equal((await mk({ vodPackage: "nada" })).status, 422); assert.equal((await upd({ connections: 6 })).status, 422); assert.equal(posts().length, 0);
  const before = neey.rows.length; neey.noEdit = true; r = await mk({ packageName: "COMPLETO S/ ADULTOS", name: "Outra" }); neey.noEdit = false; assert.equal(r.status, 200); assert.match(r.body.warning, /não confirmou o pacote/); assert.equal(neey.rows.length, before + 1, "o cliente já criado continua, sem repetir"); neey.rows.pop();
  r = await upd({ packageName: "COMPLETO C/ ADULTOS", vodPackage: "alternativo" }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.warning, null); assert.equal(neey.rows[1].vod_package, "alternativo"); r = await upd({ packageName: "COMPLETO S/ ADULTOS", vodPackage: "principal" }); assert.equal(r.status, 200, "o painel guarda principal como vod_01: " + JSON.stringify(r.body)); assert.equal(r.body.warning, null); assert.equal(neey.rows[1].package, "COMPLETO S/ ADULTOS"); assert.equal(neey.applied.length, 0, "ao editar, a tela do painel só salva a ficha");
  assert.equal((await cl("", undefined, "GET")).body.clients.find((c) => c.id === "CLI-1").vod, "principal");
  neey.mode = "sempacote"; r = await mk({ packageName: "COMPLETO C/ ADULTOS", name: "Outro nome" }); assert.equal(r.status, 200); assert.match(r.body.warning, /não confirmou os canais/); neey.mode = "";
  r = await cl("", undefined, "GET"); assert.deepEqual(r.body.account, { dueDate: "2027-01-10", monthly: true, perClient: 2, active: 5, credits: 500, late: false, blocked: false, licenseUntil: "2030-01-01T00:00:00.000Z" }); assert.doesNotMatch(JSON.stringify(r.body), /SEGREDO|CHAVEPIX/);
  r = await call(`${pn()}/check`, "POST", {}); assert.equal(r.body.credits, 500); assert.equal(r.body.dueDate, "2027-01-10"); assert.equal(r.body.licenseUntil, "2030-01-01T00:00:00.000Z"); assert.ok(r.body.clients > 0); assert.doesNotMatch(JSON.stringify(r.body), /SEGREDO|CHAVEPIX/); r = await cl("", undefined, "GET"); assert.equal(r.body.options.maxScreens, 5);
  neey.mode = "simples"; r = await cl("", undefined, "GET"); assert.equal(r.status, 200, "complementos fora do ar não derrubam a lista"); assert.equal(r.body.account, null); assert.equal((await mk({ packageName: "P", connections: 6, name: "Sem limite" })).status, 200); neey.mode = ""; assert.equal(neey.open, 0);
});
test("neey: sessão reaproveitada por minutos; se cair, entra de novo sem repetir gravação", async () => {
  process.env.PANEL_SESSION_MINUTES = "30";
  try {
    neeyRow(10); await setup(NEEY); neey.logins = 0; const list = () => cl("", undefined, "GET"); const drop = () => { neey.live.clear(); neey.open = 0; };
    const first = await Promise.all([list(), list(), call(`${pn()}/check`, "POST", {})]); assert.ok(first.every((r) => r.status === 200)); assert.equal(neey.logins, 1, "ações juntas dividem um login");
    assert.equal((await cl("", { panelClientId: "CLI-1", username: "ana1", patch: { notes: "oi" } }, "PATCH")).status, 200); assert.equal((await run()).status, "renewed"); assert.equal(neey.logins, 1); assert.equal(neey.open, 1);
    // O painel derrubou a sessão: a leitura e a gravação entram de novo, e o cliente é criado uma vez só.
    drop(); let r = await list(); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(neey.logins, 2);
    const before = neey.rows.length; const mk = (name) => create(null, { panelId, providerId: undefined, packageName: "COMPLETO C/ ADULTOS", name });
    for (const p of ["/api/update_client", "/api/activate_trial"]) { neey.dropOn = p; const n = neey.logins; if (p.endsWith("client")) { r = await mk("Sessão caiu"); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(neey.rows.length, before + 1, "criou uma vez só"); } else { neeyRow(-2); lines.set("ana1", { exp: now() - 2 * DAY }); calls.length = 0; assert.equal((await run()).status, "renewed"); assert.equal(lines.has("ana1"), true); } assert.equal(neey.dropOn, null); assert.equal(neey.logins, n + 1, p); }
    // Sessão morta que responde lista vazia em vez de recusar: não vira "painel sem clientes".
    neey.mute = true; drop(); r = await list(); neey.mute = false; assert.equal(r.status, 200); assert.ok(r.body.clients.length > 0);
    // A conta virou "crédito" com a sessão aberta: não soma dias de graça.
    neeyRow(10); await list(); neey.user = { ...neey.user, billing_type: "credito" }; lines.set("ana1", { exp: now() + 10 * DAY }); r = await run(); assert.equal(r.status, "manual", JSON.stringify(r)); assert.notEqual((await mk("Sem crédito")).status, 200);
    neey.mode = "simples"; assert.equal((await run()).status, "manual", "sem a rota da conta, confirma pelo login"); neeyRow(10); neey.user = { ...neey.user, billing_type: "mensalista" };
    // Testar o acesso entra de verdade; trocar o acesso ou remover o painel encerra a sessão.
    let n = neey.logins; assert.equal((await call(`${pn()}/check`, "POST", { fresh: true })).status, 200); assert.equal(neey.logins, n + 1);
    neey.open = neey.live.size; await setup({ ...NEEY, userId: "OUTRO" }); assert.equal(neey.live.size, 0, "saiu do acesso antigo"); assert.equal((await list()).status, 422);
    await setup(NEEY); assert.equal((await list()).status, 200); assert.equal(neey.live.size, 1); await call(pn(), "DELETE"); panelId = null; assert.equal(neey.live.size, 0, "painel removido");
    // Acabou o tempo: sai do painel.
    process.env.PANEL_SESSION_MINUTES = "0.002"; await setup(NEEY); assert.equal((await list()).status, 200); await new Promise((ok) => setTimeout(ok, 400)); assert.equal(neey.live.size, 0, "tempo esgotado"); n = neey.logins; assert.equal((await list()).status, 200); assert.equal(neey.logins, n + 1);
    await new Promise((ok) => setTimeout(ok, 300));
  } finally { delete process.env.PANEL_SESSION_MINUTES; neey.dropOn = null; neey.mute = false; neey.open = 0; neey.live.clear(); }
});
test("TVs do painel: usuário, aparelho e ficha de cada uma, sem entrar no painel; bloqueada continua na lista", async () => {
  neeyRow(10); await setup(NEEY); neey.logins = 0; const get = async () => (await call(`${pn()}/tvs`));
  let r = await get(); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(neey.logins, 0); assert.doesNotMatch(JSON.stringify(r.body), /s-ana1/);
  const t = r.body.tvs.find((x) => x.clientId === clientId); assert.equal(t.username, "ana1"); assert.equal(t.name, "Ana"); assert.equal(t.device.status, "active"); assert.equal(t.device.provider, "DNS 1"); assert.equal(t.device.username, "ana1");
  // A mesma linha de Clientes e TVs, para os menus servirem nas duas telas.
  const same = (await call(`/revenda-pro/clients?q=${encodeURIComponent(t.mac)}`)).body.data.find((x) => x.mac === t.mac); const { username: _u, ...row } = t; assert.deepEqual(row, same);
  assert.equal((await call(`/revenda-pro/devices/${t.device.id}/block`, "POST", { reason: "teste do bloqueio" })).status, 200);
  assert.equal((await get()).body.tvs.find((x) => x.mac === t.mac).device.status, "blocked"); assert.ok((await cl("", undefined, "GET")).body.clients.find((c) => c.username === "ana1").tvs.some((x) => x.mac === t.mac));
  assert.equal((await call(`/revenda-pro/devices/${t.device.id}/unblock`, "POST", { reason: "teste do bloqueio" })).status, 200);
  assert.equal((await call(`/revenda-pro/panels/${crypto.randomUUID()}/tvs`)).status, 404);
});
test("excluir DNS: sem TV leva o código junto; com TV exige destino, move as TVs e não troca o código do destino", async () => {
  const mk = async (name) => { const { id } = await db.PartnerProvider.create({ partnerId, name, baseUrl: `http://${name}.exemplo.com:8080`, playlistTemplate: "{base}/x", status: "active" }); const c = await call("/revenda-pro/codes", "POST", { providerId: id }); assert.equal(c.status, 201, JSON.stringify(c.body)); return { id, code: c.body }; };
  const codesOf = async (id) => (await call("/revenda-pro/codes")).body.data.filter((c) => c.providerId === id).map((c) => c.id).sort();
  const pre = async (d) => (await call(`/revenda-pro/providers/${d.id}/deletion-preview`)).body; const del = (d, name, body) => call(`/revenda-pro/providers/${d.id}`, "DELETE", { confirmation: name, ...body });
  const vazio = await mk("vazio"); const velho = await mk("velho"); const novo = await mk("novo");
  let v = await pre(vazio); assert.equal(v.liveActivations, 0); assert.equal(v.codeActivations, 0);
  let r = await del(vazio, "vazio", { replacementProviderId: null }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.retiredCodes, 1);
  assert.ok(!(await call("/revenda-pro/codes")).body.data.some((c) => c.id === vazio.code.id), "o código não fica solto nem vai para outro DNS"); assert.deepEqual(await codesOf(novo.id), [novo.code.id]);
  const [act] = await sql(`UPDATE activations SET provider_id = :v, partner_code_id = :c WHERE id = (SELECT id FROM activations WHERE partner_id = :p AND provider_id = :o AND status <> 'revoked' ORDER BY created_at LIMIT 1) RETURNING id, partner_code_id AS code`, { v: velho.id, c: velho.code.id, p: partnerId, o: providerId });
  v = await pre(velho); assert.equal(v.liveActivations, 1); assert.ok(v.alternatives.some((x) => x.id === novo.id));
  assert.equal((await del(velho, "velho", { replacementProviderId: null })).status, 409, "com TV e sem destino não apaga");
  r = await del(velho, "velho", { replacementProviderId: novo.id }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.retiredCodes, 0, "código com TV continua valendo");
  assert.equal((await sql(`SELECT provider_id AS v FROM activations WHERE id = :id`, { id: act.id }))[0].v, novo.id); assert.deepEqual(await codesOf(novo.id), [novo.code.id, velho.code.id].sort());
  // A TV foi para outro DNS, mas o código dela ainda é deste: também precisa de destino.
  await sql(`UPDATE activations SET provider_id = :o WHERE id = :id`, { o: providerId, id: act.id }); v = await pre(novo); assert.equal(v.liveActivations, 0); assert.equal(v.codeActivations, 1);
  assert.equal((await del(novo, "novo", { replacementProviderId: null })).status, 409);
  r = await del(novo, "novo", { replacementProviderId: providerId }); assert.equal(r.status, 200, JSON.stringify(r.body));
  await sql(`UPDATE activations SET partner_code_id = NULL WHERE id = :id`, { id: act.id }); // como estava await sql(`UPDATE partner_codes SET deleted_at = now(), status = 'revoked' WHERE id IN (:ids)`, { ids: [novo.code.id, velho.code.id] });
});
test("neey: DNS do painel são juntados aos já cadastrados; os de outro painel e os que faltam só são mostrados", async () => {
  neeyRow(10); await setup(NEEY); const mk = async (name, baseUrl, panel = null) => { const { id } = await db.PartnerProvider.create({ partnerId, name, baseUrl, playlistTemplate: "{base}/x", status: "active" }); if (panel) await sql(`UPDATE partner_providers SET panel_id = :panel WHERE id = :id`, { panel, id }); return id; };
  const other = (await call("/revenda-pro/panels", "POST", { name: "Outro", config: { type: "client_api", url: P, apiKey: "TK", secret: "SEG" } })).body.id;
  const a = await mk("Neey 1", "http://DNS1.exemplo.com:8080"); const b = await mk("Neey 2", "http://dns2.exemplo.com:8080", other); const no = await mk("Nada a ver", "http://xdns1.exemplo.com:8080");
  neey.domains = [{ domain: "dns1.exemplo.com", name: "dns 01", is_default: true }, { domain: "dns2.exemplo.com", name: "dns 02" }, { domain: "dns3.exemplo.com", name: "dns 03" }, { domain: "javascript:alert(1)", name: "x" }, { domain: "dns3.exemplo.com", name: "repetido" }];
  const ask = (join) => call(`${pn()}/domains`, "POST", { join }); const inPanel = async () => (await call("/revenda-pro/panels")).body.panels.find((p) => p.id === panelId).dns.map((d) => d.id);
  let r = await ask(false); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.joined, 0); assert.deepEqual(await inPanel(), [providerId], "só olhar não muda nada");
  r = await ask(true); assert.equal(r.body.joined, 1); assert.deepEqual((await inPanel()).sort(), [providerId, a].sort(), "os que já estavam continuam"); const [d1, d2, d3, ...rest] = r.body.domains; assert.equal(rest.length, 0);
  assert.equal(d1.dns[0].here, true); assert.equal(d2.dns[0].panel, "Outro"); assert.equal(d2.dns[0].here, false); assert.deepEqual(d3.dns, []); assert.equal(d3.suggested, "http://dns3.exemplo.com:8080");
  assert.equal((await ask(true)).body.joined, 0); assert.equal(neey.open, 0); assert.equal((await call(`/revenda-pro/panels/${other}/domains`, "POST", { join: true })).status, 409);
  await call(`/revenda-pro/panels/${other}`, "DELETE"); await sql(`UPDATE partner_providers SET deleted_at = now() WHERE id IN (:ids)`, { ids: [a, b, no] }); neey.domains = [];
});
test("neey: criar com clique duplo, resposta perdida, recusa, TV que não ativa e conta por crédito", async () => {
  neeyRow(10); await setup(NEEY); let rs = await newTv().then((m) => Promise.all([create(m), create(m)])); assert.deepEqual(rs.map((x) => x.status).sort(), [200, 409]); assert.equal(news().length, 1);
  assert.notEqual((await create(await newTv(), { phone: "1" })).status, 200); assert.equal(news().length, 1, "telefone inválido não chega ao painel");
  neeyRow(10); neey.mode = "cai"; calls.length = 0; let r = await create(await newTv()); assert.equal(r.body.ok, true, JSON.stringify(r.body)); assert.equal(news().length, 1);
  neeyRow(10); neey.mode = "recusa"; r = await create(await newTv()); assert.equal(r.status, 502); assert.equal(neey.open, 0);
  neeyRow(10); neey.mode = "mente"; r = await create(await newTv()); assert.equal(r.status, 502); assert.match(JSON.stringify(r.body), /duas vezes/);
  neeyRow(10); neey.mode = "semtv"; calls.length = 0; r = await create(await newTv()); assert.equal(r.status, 200, JSON.stringify(r.body)); console.log("SEMTV", r.body.ok, r.body.tvError); assert.ok(r.body.username && r.body.password); assert.equal(news().length, 1);
  neeyRow(10); neey.user.billing_type = "creditos"; calls.length = 0; r = await create(await newTv()); assert.equal(r.status, 409); assert.equal(news().length, 0);
});
/* ---------- XUI.one, Xtream e Activation com a mesma gestão ---------- */
const XR = { type: "xui", url: `${P}/CODE/`, apiKey: "XUIKEY", packages: {} }; const XA = { ...XR, url: `${P}/ADM/` };
const cl = (path, body, m = "POST") => call(`${pn()}/clients${path}`, m, body); const edits = () => calls.filter((c) => /edit_line|create_line|delete_line/.test(c.qs.action || ""));
test("outro painel com usuário e senha: mesmo sistema funciona igual; outro sistema é recusado antes de salvar", async () => {
  neeyRow(10); if (panelId) await call(pn(), "DELETE"); panelId = null; const L = { type: "login", url: `${P}/entrar?x=1`, userId: "Rev", apiKey: "SENHA-NEEY" }; const n = async () => (await call("/revenda-pro/panels")).body.panels.length;
  let r = await save({ ...L, apiKey: "ERRADA-7" }); assert.equal(r.status, 422); assert.match(JSON.stringify(r.body), /usuário e a senha/); assert.doesNotMatch(JSON.stringify(r.body), /ERRADA-7/); assert.equal(await n(), 0, "senha errada não fica salva");
  for (const [home, more, want] of [["<title>XUI</title>", {}, /XUI\.one/], ["<div class=cf-turnstile></div>Sigma", { json: true }, /captcha.*Sigma/], ["<h1>Oi</h1>", {}, /não é de um painel Streaming Pro/], ["<h1>x</h1>", { block: true }, /bloqueou/]]) { Object.assign(neey, { home, json: false, block: false }, more); r = await save(L); assert.ok(r.status >= 400); assert.match(JSON.stringify(r.body), want); }
  Object.assign(neey, { home: "", json: false, block: false }); assert.equal(await n(), 0);
  const v = await setup(L); assert.equal(v.type, "login"); assert.equal(v.check.clients, 2); assert.equal(v.insecure, true); assert.equal(v.caps.trash, true); assert.doesNotMatch(JSON.stringify(v), /SENHA-NEEY/);
  assert.equal((await run()).status, "renewed"); assert.equal((await cl("", undefined, "GET")).body.clients.length, 2); assert.equal((await cl("", { panelClientId: "CLI-1", username: "ana1", patch: { notes: "oi" } }, "PATCH")).status, 200);
  assert.equal((await create(null, { panelId, providerId: undefined })).status, 200); const pv = await call(`${pn()}/renewal/preview`, "POST", { username: "ana1", months: 1 }); assert.equal(pv.body.login, true); assert.equal((await cl("/trash", { panelClientId: "CLI-1", username: "ana1", confirm: true })).status, 200);
  neey.home = "<h1>fora</h1>"; r = await call(pn(), "PATCH", { name: "Novo nome", config: { type: "login", userId: "Rev" } }); neey.home = ""; assert.equal(r.status, 200, "só o nome: não depende do painel"); assert.equal(r.body.name, "Novo nome");
  assert.equal((await save({ type: "login", userId: "Rev", url: "https://example.com" })).status, 422, "senha salva não vai para outro endereço"); assert.equal((await save({ type: "login", userId: "Rev", url: P.replace("http:", "https:") })).status, 422); assert.equal(neey.open, 0);
  await call(pn(), "DELETE"); panelId = null;
});
test("xui administrador: renovar e editar preservam canais, formatos, telas, senha e notas", async () => {
  for (const mode of ["", "plain", "brackets"]) { reset(5); if (mode) xui[mode] = true; const b = { ...xui.rows[1] }; await setup(XA); const r = await run(); assert.equal(r.status, "renewed", mode + JSON.stringify(r)); assert.deepEqual({ ...xui.rows[1], exp_date: 0 }, { ...b, exp_date: 0 }, mode); }
  reset(5); const b = { ...xui.rows[1] }; const day = new Date(Date.now() + 50 * DAY * 1000).toISOString().slice(0, 10); let r = await cl("", { panelClientId: "7", username: "ana1", patch: { connections: 5, until: day, notes: "Ana VIP" }, syncCard: true }, "PATCH"); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.until, day); assert.equal(r.body.cards, 1);
  assert.deepEqual({ ...xui.rows[1], exp_date: 0 }, { ...b, exp_date: 0, max_connections: "5", reseller_notes: "Ana VIP" }); assert.equal((await cl("", { panelClientId: "7", username: "ana1", patch: { name: "X Y" } }, "PATCH")).status, 409);
  reset(5); xui.wipe = true; r = await run(); assert.equal(r.status, "manual"); assert.match(r.reason, /tirou os canais/);
});
test("xui revenda: acha a linha na página 2, usa o pacote do período, cobra uma vez e explica recusa", async () => {
  reset(5); await setup(XR); const mine = xui.rows.pop(); for (let k = 0; k < 70; k += 1) xui.rows.push({ ...mine, id: `x${k}`, username: `outro${k}`, password: "S-OUTRO" }); xui.rows.push(mine);
  let r = await cl("", undefined, "GET"); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.clients.length, 72); assert.equal(r.body.caps.period, "package"); assert.deepEqual(r.body.caps.edit, ["notes"]); assert.doesNotMatch(JSON.stringify(r.body), /S-OUTRO|s-ana1|password/);
  const a = r.body.clients.find((c) => c.username === "ana1"); assert.equal(a.tvs.length, 1); assert.equal(a.package, "Mensal"); assert.equal(a.online, 1);
  calls.length = 0; r = await cl("/renew", { username: "ana1", months: 3, packageId: "P3", confirm: true }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(edits().length, 1); assert.equal(edits()[0].b.package, "P3"); assert.equal(mine.bouquet, "[1,2,5]");
  xui.mode = "recusa"; r = await cl("/renew", { username: "ana1", months: 1, packageId: "P1", confirm: true }); assert.equal(r.status, 502); assert.match(JSON.stringify(r.body), /sem crédito/); assert.doesNotMatch(JSON.stringify(r.body), /XUIKEY/);
  xui.mode = ""; r = await run(6); assert.equal(r.status, "manual"); assert.match(r.reason, /6 meses/); assert.equal((await cl("", { panelClientId: "7", username: "ana1", patch: { connections: 5 } }, "PATCH")).status, 409);
});
test("xui: criar, bloquear, ver acesso, apagar, conferir a chave", async () => {
  for (const cfg of [XR, XA]) {
    reset(5); await setup(cfg); let r = await call(`${pn()}/packages`); assert.deepEqual(r.body.packages.map((p) => p.id), ["P1", "P3"], "teste não entra na lista de pagos");
    calls.length = 0; r = await create(null, { panelId, providerId: undefined, packageName: "P1", months: 1 }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.warning, null); const made = xui.rows.at(-1); assert.equal(made.username, r.body.username); assert.equal(made.is_trial, "0"); assert.equal(made.bouquet, "[1,2]"); assert.match(made.reseller_notes, /Fulano/); assert.equal(edits().length, 1);
    if (cfg === XR) assert.equal(edits()[0].b.trial, "0"); assert.equal((await create(null, { panelId, packageName: "PT" })).status, 422);
    const ref = { panelClientId: "7", username: "ana1" }; assert.equal((await cl("/block", { ...ref, on: true, confirm: true })).status, 200); assert.equal(xui.rows[1].enabled, "0"); assert.equal((await cl("", undefined, "GET")).body.clients.find((c) => c.id === "7").blocked, true); assert.equal((await cl("/block", { ...ref, on: false, confirm: true })).status, 200);
    assert.deepEqual((await cl("/access", ref)).body, { username: "ana1", password: "s-ana1", dns: null }); assert.equal((await cl("/access", { ...ref, username: "ana10" })).status, 404);
    assert.equal((await cl("/trash", { ...ref, confirm: true })).status, 409); assert.equal((await cl("/purge", { ...ref, username: "ana10", confirm: true })).status, 404); assert.equal((await cl("/purge", { ...ref, confirm: true })).status, 200); assert.equal(xui.rows.some((x) => x.id === "7"), false);
    r = await call(`${pn()}/check`, "POST", {}); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.clients, 2); assert.equal(r.body.credits, cfg === XR ? 12 : null); assert.deepEqual((await cl("", undefined, "GET")).body.account, cfg === XR ? { credits: 12, monthly: false } : null);
  }
  await setup({ ...XR, apiKey: "ERRADA" }); const r = await call(`${pn()}/check`, "POST", {}); assert.equal(r.status, 502); assert.match(JSON.stringify(r.body), /API Key inválida/); assert.doesNotMatch(JSON.stringify(r.body), /ERRADA/);
});
test("xtream: lista pelas TVs, cria com bouquets, edita e renova; sem apagar", async () => {
  reset(8); await setup({ type: "xtream", url: P }); let r = await cl("", undefined, "GET"); assert.equal(r.status, 200, JSON.stringify(r.body)); const a = r.body.clients.find((c) => c.username === "ana1"); assert.ok(a.until && !a.unread); assert.equal(a.name, "Ana"); assert.doesNotMatch(JSON.stringify(r.body), /s-ana1/);
  r = await create(null, { panelId, packageName: "" }); assert.equal(r.status, 422); assert.match(JSON.stringify(r.body), /bouquets/); await setup({ type: "xtream", bouquets: "1, 2" }); r = await create(null, { panelId, packageName: "", months: 1 }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(lines.has(r.body.username));
  const day = new Date(Date.now() + 60 * DAY * 1000).toISOString().slice(0, 10); r = await cl("", { panelClientId: "ana1", username: "ana1", patch: { until: day } }, "PATCH"); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.until, day);
  r = await cl("/renew", { username: "ana1", months: 1, confirm: true }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal((await cl("/purge", { panelClientId: "ana1", username: "ana1", confirm: true })).status, 409); assert.equal((await cl("/access", { panelClientId: "ana1", username: "ana1" })).body.password, "s-ana1");
  blind = true; r = await cl("", undefined, "GET"); blind = false; assert.equal(r.status, 200); assert.equal(r.body.clients.find((c) => c.username === "ana1").unread, true, "servidor fora do ar: mostra a data da ficha");
});
test("activation: confere a chave, lista pacotes, cria e renova", async () => {
  reset(8); await setup({ type: "activation", url: `${P}/api/api.php`, apiKey: "K" }); assert.equal((await call(`${pn()}/check`, "POST", {})).body.credits, 40); assert.deepEqual((await call(`${pn()}/packages`)).body.packages.map((p) => p.id), ["all", "7"]);
  let r = await create(null, { panelId, packageName: "all", months: 3 }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.username, "actnovo"); assert.equal(r.body.password, "pp123456"); assert.equal((await create(null, { panelId, packageName: "all", months: 2 })).status, 422);
  r = await cl("/renew", { username: "ana1", months: 1, confirm: true }); assert.equal(r.status, 200, JSON.stringify(r.body)); await setup({ type: "activation", apiKey: "RUIM-9" }); r = await call(`${pn()}/check`, "POST", {}); assert.equal(r.status, 422); assert.doesNotMatch(JSON.stringify(r.body), /RUIM-9/);
});
test("teste grátis no XUI: vai como teste (não gasta crédito) e com data aceita", async () => {
  reset(5); assert.equal((await call(url(), "PUT", { panelType: "xui", url: `${P}/CODE/`, apiKey: "XUIKEY", packageId: "P1", enabled: true })).status, 200); calls.length = 0; const r = await call(`${url()}/check`, "POST", {}); assert.equal(r.status, 200, JSON.stringify(r.body)); const b = edits()[0].b; assert.equal(b.trial, "1"); assert.match(b.exp_date, /^\d{4}-/); assert.equal(xui.rows.at(-1).is_trial, "1"); await call(url(), "DELETE");
});
test("neey: Pix pago renova; Tentar de novo não repete o que já renovou", async () => {
  neeyRow(5); await setup(NEEY); neey.mode = "recusa"; const p = await pay(); assert.equal((await p.line()).s, "failed");
  neey.mode = ""; calls.length = 0; let r = await call(`/revenda-pro/whatsapp/renewals/${p.id}/line-retry`, "POST", {}); assert.equal(r.body.status, "renewed", JSON.stringify(r.body)); assert.equal(posts().length, 1);
  await sql(`UPDATE whatsapp_renewals SET line_status = 'failed' WHERE id = :id`, { id: p.id }); calls.length = 0;
  r = await call(`/revenda-pro/whatsapp/renewals/${p.id}/line-retry`, "POST", {}); assert.equal(r.body.status, "renewed"); assert.equal(posts().length, 0);
});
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
const relist = async (cfg, prepare, pass = "s-ana1") => { // cliente apagado do painel e do servidor, e depois pago
  const enc = encryptSecret(JSON.stringify({ username: "ana1", password: pass })); await sql(`UPDATE activations SET credentials_enc = :e WHERE partner_id = :p`, { e: enc, p: partnerId });
  reset(); await setup(cfg); prepare(); lines.delete("ana1"); calls.length = 0; const l = await (await pay()).line();
  const [a] = await sql(`SELECT credentials_enc AS e FROM activations WHERE partner_id = :p`, { p: partnerId }); return { ...l, user: JSON.parse(decryptSecret(a.e)).username };
};
test("linha apagada do painel: cria outra em cada sistema e troca o acesso da TV", async () => {
  let r = await relist({ ...NEEY, newPackage: "" }, () => { neeyRow(5); neey.trash = [neey.rows.pop()]; }); assert.equal(r.s, "renewed", r.e); // na lixeira: mesmo pacote e telas de antes
  let row = neey.rows.at(-1); assert.deepEqual([row.username, row.package, row.connections, row.name], [r.user, "COMPLETO S/ ADULTOS", 3, "Ana"]);
  const gone = () => { neeyRow(5); neey.rows.pop(); };
  r = await relist(NEEY, gone); assert.equal(r.s, "manual"); assert.match(r.e, /não sei em qual pacote/); assert.equal(news().length, 0); assert.equal(r.user, "ana1");
  r = await relist({ ...NEEY, newPackage: "COMPLETO C/ ADULTOS" }, gone); assert.equal(r.s, "renewed", r.e); row = neey.rows.at(-1); assert.deepEqual([row.username, row.package], [r.user, "COMPLETO C/ ADULTOS"]);
  for (const path of ["CODE", "ADM"]) { r = await relist({ type: "xui", url: `${P}/${path}/`, apiKey: "XUIKEY", packages: { 1: "P1" } }, () => { xui.rows = []; }); assert.equal(r.s, "renewed", r.e); assert.equal(xui.rows[0].username, r.user); }
  r = await relist({ type: "xtream", url: P, bouquets: "1,2" }, () => {}, "outra"); assert.equal(r.s, "renewed", r.e); assert.ok(lines.has(r.user) && r.user !== "ana1");
  r = await relist({ type: "xtream", url: P, bouquets: "" }, () => {}, "outra"); assert.match(r.e, /bouquets/); assert.equal(r.user, "ana1");
  await relist(NEEY, () => {}); // volta ao acesso de sempre
});

test("removida a renovação, o pagamento segue valendo e avisa para renovar à mão", async () => {
  reset(); assert.equal((await call(pn(), "DELETE")).status, 200); panelId = null; const p = await pay(); const l = await p.line(); assert.equal(l.s, "manual"); assert.match(l.e, /não está configurada/);
});
