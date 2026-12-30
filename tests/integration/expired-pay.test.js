// Conta vencida: a TV oferece pagar em toda abertura. Lista apagada do painel: cria outra depois do Pix, ou chama o atendente.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { fakeSigma } from "./fake-sigma.js";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.ALLOW_PRIVATE_SOURCES = "true";
let PAY = Date.now() * 100; // como no Mercado Pago: número nunca repetido, nem entre arquivos de teste
const S = fakeSigma(); const sent = []; const pays = []; let paid = null; let ghost = false; let lost = false;
const srv = http.createServer((req, res) => { let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
  const u = new URL(req.url, "http://x"); const send = (o, st = 200) => { res.writeHead(st, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (lost && u.pathname.includes("/by-username/")) return send({ message: "x" }, 404);
  if (S.handle(req, res, raw)) return;
  if (u.pathname.startsWith("/message/sendText")) { sent.push(JSON.parse(raw).text); return send({ key: { id: `B${sent.length}` } }); }
  if (u.pathname.startsWith("/chatbot")) { const c = S.add({ package_id: "PkTA", expires_at: new Date(Date.now() + 4 * 3600e3).toISOString() }); return send({ username: c.username, password: c.password }); }
  if (u.pathname === "/player_api.php") { const c = S.customers.find((x) => x.username === u.searchParams.get("username") && x.password === u.searchParams.get("password") && (!x.deleted_at || ghost)); return send({ user_info: c ? { auth: 1, status: "Active", username: c.username, password: c.password, exp_date: String(Math.floor(Date.parse(c.expires_at) / 1000)) } : { auth: 0 }, server_info: {} }); }
  if (u.pathname.startsWith("/v1/payments")) { if (req.method === "GET") return send({ id: 1, status: paid ? "approved" : "pending", payment_method_id: "pix", transaction_amount: 9999, external_reference: paid }); const b = JSON.parse(raw); pays.push(b); return send({ id: (PAY += 1), date_of_expiration: b.date_of_expiration, point_of_interaction: { transaction_data: { qr_code: "PIXCOPIA" } } }, 201); }
  return send({}, 404);
}); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r)); const P = `http://127.0.0.1:${srv.address().port}`;
process.env.MP_API_BASE = P; process.env.EVOLUTION_API_URL = P; process.env.EVOLUTION_API_KEY = "k";
const { createApp } = await import("../../src/app.js"); const db = await import("../../src/db/models/index.js"); const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword, encryptSecret, decryptSecret } = await import("../../src/shared/crypto.js"); const bot = await import("../../src/modules/whatsapp/bot.service.js"); const { checkRenewal } = await import("../../src/modules/whatsapp/renew.service.js");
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
  [{ id: partnerId }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, app_renew_enabled, app_renew_fee_cents) VALUES ('Loja', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid', true, 0) RETURNING id`, { s: `xp-${s}` });
  await db.AdminUser.create({ name: "D", email: `xp-${s}@example.test`, passwordHash: await hashPassword(password), role: "partner", partnerId });
  providerId = (await db.PartnerProvider.create({ partnerId, name: "DNS", baseUrl: P, playlistTemplate: "{base}/get.php?username={username}&password={password}", status: "active" })).id;
  await sql(`INSERT INTO partner_codes (partner_id, provider_id, code, status) VALUES (:p, :v, :c, 'active')`, { p: partnerId, v: providerId, c: CODE });
  [B] = await sql(`INSERT INTO whatsapp_bots (partner_id, instance_name, webhook_secret, status, phone, mp_token_enc, settings) VALUES (:p, :i, :k, 'connected', '5598900000000', :t, CAST(:s AS jsonb)) RETURNING id, webhook_secret AS secret`,
    { p: partnerId, i: `xp-${s}`, k: "ab".repeat(16), t: encryptSecret("T"), s: JSON.stringify({ renew: { enabled: true, prices: { 1: 3500, 3: 9000 } } }) });
  server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`;
  token = (await call("/auth/login", "POST", { email: `xp-${s}@example.test`, password, audience: "partner" }, null)).body.accessToken;
  let r = await call(`/revenda-pro/trial-generators/${providerId}`, "PUT", { panelType: "chatbot", url: `${P}/chatbot/x`, hours: 4, dailyLimit: 100 }); assert.ok(r.status < 300, JSON.stringify(r.body));
  r = await call("/revenda-pro/panels", "POST", { name: "Sigma", config: { type: "sigma", url: P, apiKey: "TOK-SIGMA", packages: { 1: "Pk1A" } }, providerIds: [providerId] }); assert.equal(r.status, 201, JSON.stringify(r.body));
});
after(async () => { server?.close(); srv.close(); await sequelize.close(); });
beforeEach(() => { from = `55989${String(Date.now()).slice(-4)}${String(1000 + (n += 1)).slice(-4)}`; paid = null; pays.length = 0; });

const mk = (days) => S.add({ expires_at: new Date(Date.now() + days * 864e5).toISOString() });
const day = (n) => new Date(Date.now() + n * 864e5).toLocaleDateString("en-CA", { timeZone: "America/Fortaleza" });
const ficha = async (d, due, more = {}) => call("/revenda-pro/clients", "POST", { mac: d.mac, name: "Ana", dueDate: due, ...more });
const offer = async (d, launch = randomUUID()) => (await call(`/client/renew/offer?launchId=${launch}`, "GET", null, d.token)).body;
const credsOf = async (mac) => { const [a] = await sql(`SELECT credentials_enc AS e FROM activations WHERE partner_id IS NOT NULL AND trim(mac) = :m AND status = 'active'`, { m: mac }); return JSON.parse(decryptSecret(a.e)); };
const posts = () => S.calls.filter((c) => c.m === "POST" && c.p === "/customers").length;
const lastRow = async () => (await sql(`SELECT id, status, line_status AS line, line_error AS err FROM whatsapp_renewals WHERE partner_id = :p ORDER BY created_at DESC LIMIT 1`, { p: partnerId }))[0];
const buy = async (d) => { const r = await call("/client/renew", "POST", { option: 0 }, d.token); assert.equal(r.status, 200, JSON.stringify(r.body)); await pay(); await waitFor(async () => (await lastRow()).line); return (await call(`/client/renew/${r.body.id}`, "GET", null, d.token)).body; };
beforeEach(() => { ghost = false; lost = false; S.credits = 50; S.drop = ""; S.calls.length = 0; sent.length = 0; });

test("vencida: oferece pagar em toda abertura, e o aviso que abre a tela no Android vem junto", async () => {
  const c = mk(20); const d = await tv(c); await ficha(d, day(-4));
  const l = randomUUID(); const a = await offer(d, l); assert.equal(a.visible, true); assert.match(a.message, /venceu em/); assert.equal(a.expired, true);
  assert.equal((await offer(d, l)).key, a.key); assert.notEqual((await offer(d)).key, a.key); // mesma abertura não repete; abrir de novo pergunta de novo
  const { noticeForActivation } = await import("../../src/modules/clients/expiry-notice.service.js"); const [{ id }] = await sql(`SELECT id FROM activations WHERE partner_id IS NOT NULL AND trim(mac) = :m`, { m: d.mac });
  const n = await noticeForActivation(id, l); assert.deepEqual([n.visible, n.noticeKey], [true, a.key]); assert.match(n.message, /venceu/);
  await sql(`UPDATE reseller_clients SET due_date = :x WHERE trim(mac) = :m`, { x: day(2), m: d.mac }); assert.equal((await offer(d)).key, (await offer(d)).key); // antes de vencer: 1 vez por dia
  await sql(`UPDATE reseller_clients SET due_date = :x WHERE trim(mac) = :m`, { x: day(40), m: d.mac }); assert.equal((await offer(d)).visible, false); assert.equal((await noticeForActivation(id, l)).visible, false);
});

test("lista apagada do painel: paga na TV, cria outra e troca o acesso sozinho", async () => {
  const c = mk(20); const d = await tv(c); await ficha(d, day(-4), { phone: "98911112222" }); c.deleted_at = "x";
  const r = await buy(d); assert.equal(r.status, "paid"); assert.match(r.message, /Renovado até/); assert.equal(posts(), 1);
  const nova = S.customers.at(-1); assert.equal(nova.package_id, "Pk1A"); assert.equal(nova.name, "Ana"); assert.deepEqual(await credsOf(d.mac), { username: nova.username, password: nova.password });
  await waitFor(async () => (await alerts())[0]?.title === "Renovação paga: lista nova criada"); const [al] = await alerts(); assert.match(al.message, new RegExp(`${c.username} → ${nova.username}`)); assert.ok(!al.message.includes(nova.password));
  assert.equal(sent.length, 0); assert.equal((await card(d.mac)).due > day(20), true);
});

test("não conseguiu criar: avisa a revenda, o cliente na TV e no WhatsApp; Tentar de novo resolve", async () => {
  const c = mk(20); const d = await tv(c); await ficha(d, day(-4), { phone: "98933334444" }); c.deleted_at = "x"; S.credits = 0;
  const r = await buy(d); assert.match(r.message, /chamamos o atendente/); await waitFor(() => sent.length); assert.match(sent[0], /Pagamento recebido[\s\S]*chamei o atendente para finalizar/);
  await waitFor(async () => (await alerts())[0]?.title === "Cliente pagou e está sem lista"); const [al] = await alerts(); assert.equal(al.title, "Cliente pagou e está sem lista"); assert.match(al.message, /R\$ .*não consegui criar outro/);
  S.credits = 9; const row = await lastRow(); const t = await call(`/revenda-pro/whatsapp/renewals/${row.id}/line-retry`, "POST", {}); assert.equal(t.status, 200, JSON.stringify(t.body)); assert.equal(t.body.status, "renewed", t.body.message);
  assert.equal((await credsOf(d.mac)).username, S.customers.at(-1).username);
});

test("pela opção 5 do WhatsApp: mensagem do atendente e conversa marcada", async () => {
  const c = mk(20); const d = await tv(c); await ficha(d, day(-4), { phone: from.slice(2) }); c.deleted_at = "x"; S.credits = 0;
  assert.match(await say("5"), /venceu em/); assert.match(await say("1"), /PIXCOPIA/); sent.length = 0; await pay(); await waitFor(() => sent.length);
  assert.match(sent[0], /chamei o atendente para finalizar/); const [h] = await sql(`SELECT wants_attendant_at AS w, paused_until > now() AS p FROM whatsapp_chats WHERE bot_id = :b AND jid LIKE :j`, { b: B.id, j: `${from}%` }); assert.ok(h.w && h.p);
});

test("painel não confirmou a criação: não cria a segunda ao tentar de novo", async () => {
  const c = mk(20); const d = await tv(c); await ficha(d, day(-4)); c.deleted_at = "x"; lost = true; S.drop = "POST customers";
  await buy(d); let row = await lastRow(); assert.equal(row.line, "manual"); assert.match(row.err, /lista nova já pode/); assert.equal(posts(), 1);
  lost = false; for (let i = 0; i < 2; i += 1) { await call(`/revenda-pro/whatsapp/renewals/${row.id}/line-retry`, "POST", {}); row = await lastRow(); assert.match(row.err, /lista nova já pode/); } assert.equal(posts(), 1);
});

test("painel não acha, mas o servidor ainda conhece a linha: não cria duas", async () => {
  const c = mk(20); const d = await tv(c); await ficha(d, day(-4)); c.deleted_at = "x"; ghost = true; await buy(d); assert.equal(posts(), 0); assert.match((await lastRow()).err, /ainda existe no servidor/);
});

test("TV sem ficha e lista vencida no servidor: oferece, cobra e cadastra o cliente", async () => {
  const c = mk(20); const d = await tv(c); assert.equal((await offer(d)).visible, false); c.expires_at = new Date(Date.now() - 3 * 864e5).toISOString();
  const o = await offer(d); assert.equal(o.visible, true); assert.match(o.message, /venceu em/); assert.equal(await card(d.mac), undefined);
  assert.match((await buy(d)).message, /Renovado até/); assert.equal((await card(d.mac)).due > day(20), true); assert.ok(new Date(c.expires_at) > new Date(Date.now() + 25 * 864e5));
});

test("servidor reiniciou no meio do pagamento: chama a revenda em vez de repetir", async () => {
  const c = mk(20); const d = await tv(c); await ficha(d, day(-4)); await buy(d); const row = await lastRow(); await sql(`UPDATE whatsapp_renewals SET line_status = NULL, paid_at = now() - interval '20 minutes' WHERE id = :id`, { id: row.id }); await sql(`DELETE FROM panel_alerts WHERE partner_id = :p`, { p: partnerId });
  const n0 = S.calls.length; const { pollPending } = await import("../../src/modules/whatsapp/renew.service.js"); await pollPending(); await pollPending(); assert.equal((await lastRow()).line, "manual"); assert.equal((await alerts()).length, 1); assert.equal(S.calls.length, n0);
});
