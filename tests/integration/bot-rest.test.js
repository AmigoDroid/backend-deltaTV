// Depois de um "ok" ou de encerrar, o bot não puxa assunto, mas continua atendendo quem escolhe uma opção.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { fakeSigma } from "./fake-sigma.js";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.ALLOW_PRIVATE_SOURCES = "true";
const S = fakeSigma(); const sent = []; const pays = []; let paid = null;
const srv = http.createServer((req, res) => { let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
  const u = new URL(req.url, "http://x"); const send = (o, st = 200) => { res.writeHead(st, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (S.handle(req, res, raw)) return;
  if (u.pathname.startsWith("/message/sendText")) { sent.push(JSON.parse(raw).text); return send({ key: { id: `B${sent.length}` } }); }
  if (u.pathname.startsWith("/chatbot")) { const c = S.add({ package_id: "PkTA", expires_at: new Date(Date.now() + 4 * 3600e3).toISOString() }); return send({ username: c.username, password: c.password }); }
  if (u.pathname === "/player_api.php") { const c = S.customers.find((x) => x.username === u.searchParams.get("username") && x.password === u.searchParams.get("password")); return send({ user_info: c ? { auth: 1, status: "Active", username: c.username, password: c.password, exp_date: String(Math.floor(Date.parse(c.expires_at) / 1000)) } : { auth: 0 }, server_info: {} }); }
  if (u.pathname.startsWith("/v1/payments")) { if (req.method === "GET") return send({ id: 1, status: paid ? "approved" : "pending", payment_method_id: "pix", transaction_amount: 9999, external_reference: paid }); const b = JSON.parse(raw); pays.push(b); return send({ id: 1000 + pays.length, date_of_expiration: b.date_of_expiration, point_of_interaction: { transaction_data: { qr_code: "PIXCOPIA" } } }, 201); }
  return send({}, 404);
}); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r)); const P = `http://127.0.0.1:${srv.address().port}`;
process.env.MP_API_BASE = P; process.env.EVOLUTION_API_URL = P; process.env.EVOLUTION_API_KEY = "k";
const { createApp } = await import("../../src/app.js"); const db = await import("../../src/db/models/index.js"); const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword, encryptSecret } = await import("../../src/shared/crypto.js"); const bot = await import("../../src/modules/whatsapp/bot.service.js"); const { checkRenewal } = await import("../../src/modules/whatsapp/renew.service.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0]; const password = "Only-for-local-tests-2026!";
let server; let base; let token; let partnerId; let providerId; let B; let from; let n = 0; const CODE = `T${randomUUID().slice(0, 7)}`.toUpperCase();
const call = async (path, method = "GET", body, tk = token) => { const r = await fetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(tk ? { Authorization: `Bearer ${tk}` } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const say = async (text) => { sent.length = 0; await bot.handleWebhook(B.id, B.secret, { event: "messages.upsert", data: { key: { remoteJid: `${from}@s.whatsapp.net`, id: randomUUID(), fromMe: false }, pushName: "Zé Silva", message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000) } }); return sent.join("\n---\n"); };
const alerts = async () => (await sql(`SELECT title, message FROM panel_alerts WHERE partner_id = :p ORDER BY created_at DESC`, { p: partnerId }));
const tv = async (c) => { n += 1; const h = randomUUID().replace(/-/g, "").toUpperCase(); const mac = `AA:${h.slice(0, 2)}:${h.slice(2, 4)}:${h.slice(4, 6)}:${h.slice(6, 8)}:${h.slice(8, 10)}`; const r = await call("/client/activate/partner", "POST", { code: CODE, username: c.username, password: c.password, mac, installationId: randomUUID(), platform: "android_tv" }, null); assert.ok(r.status < 300, JSON.stringify(r.body)); return { mac, token: r.body.accessToken || r.body.session?.accessToken || r.body.tokens?.accessToken }; };
const card = async (mac) => (await sql(`SELECT name, phone, is_trial AS trial, due_date::text AS due, trial_ends_at AS ends FROM reseller_clients WHERE partner_id = :p AND trim(mac) = :mac`, { p: partnerId, mac }))[0];
const pay = async () => { const [r] = await sql(`SELECT id FROM whatsapp_renewals WHERE partner_id = :p ORDER BY created_at DESC LIMIT 1`, { p: partnerId }); paid = r.id; await checkRenewal(r.id); paid = null; return (await sql(`SELECT status, line_status AS line, line_error AS err FROM whatsapp_renewals WHERE id = :id`, { id: r.id }))[0]; };
const waitFor = async (f) => { for (let i = 0; i < 60; i += 1) { if (await f()) return; await new Promise((r) => setTimeout(r, 50)); } };
before(async () => {
  const s = randomUUID().slice(0, 8);
  [{ id: partnerId }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, app_renew_enabled, app_renew_fee_cents) VALUES ('Loja', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid', true, 0) RETURNING id`, { s: `br-${s}` });
  await db.AdminUser.create({ name: "D", email: `br-${s}@example.test`, passwordHash: await hashPassword(password), role: "partner", partnerId });
  providerId = (await db.PartnerProvider.create({ partnerId, name: "DNS", baseUrl: P, playlistTemplate: "{base}/get.php?username={username}&password={password}", status: "active" })).id;
  await sql(`INSERT INTO partner_codes (partner_id, provider_id, code, status) VALUES (:p, :v, :c, 'active')`, { p: partnerId, v: providerId, c: CODE });
  [B] = await sql(`INSERT INTO whatsapp_bots (partner_id, instance_name, webhook_secret, status, phone, mp_token_enc, settings) VALUES (:p, :i, :k, 'connected', '5598900000000', :t, CAST(:s AS jsonb)) RETURNING id, webhook_secret AS secret`,
    { p: partnerId, i: `br-${s}`, k: "ab".repeat(16), t: encryptSecret("T"), s: JSON.stringify({ renew: { enabled: true, prices: { 1: 3500, 3: 9000 } } }) });
  server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`;
  token = (await call("/auth/login", "POST", { email: `br-${s}@example.test`, password, audience: "partner" }, null)).body.accessToken;
  let r = await call(`/revenda-pro/trial-generators/${providerId}`, "PUT", { panelType: "chatbot", url: `${P}/chatbot/x`, hours: 4, dailyLimit: 100 }); assert.ok(r.status < 300, JSON.stringify(r.body));
  r = await call("/revenda-pro/panels", "POST", { name: "Sigma", config: { type: "sigma", url: P, apiKey: "TOK-SIGMA", packages: { 1: "Pk1A" } }, providerIds: [providerId] }); assert.equal(r.status, 201, JSON.stringify(r.body));
});
after(async () => { server?.close(); srv.close(); await sequelize.close(); });
beforeEach(() => { from = `55989${String(Date.now()).slice(-4)}${String(1000 + (n += 1)).slice(-4)}`; paid = null; pays.length = 0; });

const none = async (text) => { await say(text); await new Promise((r) => setTimeout(r, 120)); assert.equal(sent.length, 0, `${text}: ${sent[0]}`); };
const chatOf = async () => (await sql(`SELECT id, paused_until AS p FROM whatsapp_chats WHERE bot_id = :b AND jid = :j`, { b: B.id, j: `${from}@s.whatsapp.net` }))[0];

test("ok ou obrigado depois do teste: agradece uma vez e segue atendendo 2 e 5", async () => {
  assert.match(await say("oi"), /Teste grátis/); assert.match(await say("1"), /Senha/); assert.match(await say("ok"), /Por nada/);
  await none("👍"); await none("obrigado pela ajuda"); await none("tchau"); await none("minha tia chegou"); // não puxa assunto
  assert.match(await say("2"), /Qual é o seu aparelho/); assert.match(await say("1"), /passo a passo|Último passo/);
  assert.match(await say("valeu"), /Por nada/); assert.match(await say("5"), /ainda não foi aberto na TV/);
  assert.match(await say("ok"), /Por nada/); assert.match(await say("quero falar com atendente"), /chamei o atendente/);
});

test("encerrou: a opção direta, o oi e o menu funcionam", async () => {
  await say("oi"); assert.match(await say("4"), /encerrado/); await none("hmm"); assert.match(await say("oi"), /Teste grátis/);
  await say("encerrar"); assert.match(await say("2"), /Qual é o seu aparelho/); await say("menu"); await say("4"); assert.match(await say("menu"), /Teste grátis/);
});

test("com atendente ou com a revenda na conversa: fica mudo até menu; encerrar pelo painel libera as opções", async () => {
  await say("oi"); assert.match(await say("3"), /chamei o atendente/); await none("5"); await none("2"); await none("oi");
  assert.equal((await call(`/revenda-pro/whatsapp/chats/${(await chatOf()).id}/close`, "POST", {})).status, 200); assert.equal((await chatOf()).p, null); await none("obrigado"); assert.match(await say("2"), /Qual é o seu aparelho/);
  await bot.handleWebhook(B.id, B.secret, { event: "messages.upsert", data: { key: { remoteJid: `${from}@s.whatsapp.net`, id: randomUUID(), fromMe: true }, message: { conversation: "Oi, sou eu" }, messageTimestamp: Math.floor(Date.now() / 1000) } });
  await none("2"); await none("ok"); assert.match(await say("menu"), /Teste grátis/);
});
