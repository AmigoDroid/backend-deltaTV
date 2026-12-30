// Cliente em teste paga e continua: pede o teste no WhatsApp, entra na TV e assina (WhatsApp ou TV) com o mesmo usuário.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { fakeSigma } from "./fake-sigma.js";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.ALLOW_PRIVATE_SOURCES = "true";
let PAY = Date.now() * 100; // como no Mercado Pago: número nunca repetido, nem entre arquivos de teste
const S = fakeSigma(); const sent = []; const pays = []; let paid = null;
const srv = http.createServer((req, res) => { let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
  const u = new URL(req.url, "http://x"); const send = (o, st = 200) => { res.writeHead(st, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (S.handle(req, res, raw)) return;
  if (u.pathname.startsWith("/message/sendText")) { sent.push(JSON.parse(raw).text); return send({ key: { id: `B${sent.length}` } }); }
  if (u.pathname.startsWith("/chatbot")) { const c = S.add({ package_id: "PkTA", expires_at: new Date(Date.now() + 4 * 3600e3).toISOString() }); return send({ username: c.username, password: c.password }); }
  if (u.pathname === "/player_api.php") { const c = S.customers.find((x) => x.username === u.searchParams.get("username") && x.password === u.searchParams.get("password")); return send({ user_info: c ? { auth: 1, status: "Active", username: c.username, password: c.password, exp_date: String(Math.floor(Date.parse(c.expires_at) / 1000)) } : { auth: 0 }, server_info: {} }); }
  if (u.pathname.startsWith("/v1/payments")) { if (req.method === "GET") return send({ id: 1, status: paid ? "approved" : "pending", payment_method_id: "pix", transaction_amount: 9999, external_reference: paid }); const b = JSON.parse(raw); pays.push(b); return send({ id: (PAY += 1), date_of_expiration: b.date_of_expiration, point_of_interaction: { transaction_data: { qr_code: "PIXCOPIA" } } }, 201); }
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
  [{ id: partnerId }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, app_renew_enabled, app_renew_fee_cents) VALUES ('Loja', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid', true, 0) RETURNING id`, { s: `tb-${s}` });
  await db.AdminUser.create({ name: "D", email: `tb-${s}@example.test`, passwordHash: await hashPassword(password), role: "partner", partnerId });
  providerId = (await db.PartnerProvider.create({ partnerId, name: "DNS", baseUrl: P, playlistTemplate: "{base}/get.php?username={username}&password={password}", status: "active" })).id;
  await sql(`INSERT INTO partner_codes (partner_id, provider_id, code, status) VALUES (:p, :v, :c, 'active')`, { p: partnerId, v: providerId, c: CODE });
  [B] = await sql(`INSERT INTO whatsapp_bots (partner_id, instance_name, webhook_secret, status, phone, mp_token_enc, settings) VALUES (:p, :i, :k, 'connected', '5598900000000', :t, CAST(:s AS jsonb)) RETURNING id, webhook_secret AS secret`,
    { p: partnerId, i: `tb-${s}`, k: "ab".repeat(16), t: encryptSecret("T"), s: JSON.stringify({ renew: { enabled: true, prices: { 1: 3500, 3: 9000 } } }) });
  server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`;
  token = (await call("/auth/login", "POST", { email: `tb-${s}@example.test`, password, audience: "partner" }, null)).body.accessToken;
  let r = await call(`/revenda-pro/trial-generators/${providerId}`, "PUT", { panelType: "chatbot", url: `${P}/chatbot/x`, hours: 4, dailyLimit: 100 }); assert.ok(r.status < 300, JSON.stringify(r.body));
  r = await call("/revenda-pro/panels", "POST", { name: "Sigma", config: { type: "sigma", url: P, apiKey: "TOK-SIGMA", packages: { 1: "Pk1A" } }, providerIds: [providerId] }); assert.equal(r.status, 201, JSON.stringify(r.body));
});
after(async () => { server?.close(); srv.close(); await sequelize.close(); });
beforeEach(() => { from = `55989${String(Date.now()).slice(-4)}${String(1000 + (n += 1)).slice(-4)}`; paid = null; pays.length = 0; });

test("WhatsApp: pede o teste, entra na TV, paga pela opção 5 e o mesmo usuário vira oficial", async () => {
  const t = await say("1"); assert.match(t, /Senha/); assert.match(t, /digite \*5\*/); const c = S.customers.at(-1);
  assert.match(await say("5"), /ainda não foi aberto na TV/); assert.equal(pays.length, 0);
  const { mac } = await tv(c); const k = await card(mac); assert.equal(k.trial, true); assert.equal(k.phone.replace(/\D/g, "").slice(-8), from.slice(-8)); assert.equal(k.name, "Zé Silva"); assert.ok(new Date(k.ends) > new Date());
  assert.match(await say("quero assinar"), /teste grátis[\s\S]*R\$ 35,00[\s\S]*R\$ 90,00/); assert.match(await say("1"), /PIXCOPIA/); assert.equal(pays[0].transaction_amount, 35);
  const r = await pay(); assert.deepEqual([r.status, r.line], ["paid", "renewed"], r.err); assert.equal(c.is_trial, "NO"); assert.equal(c.package_id, "Pk1A"); assert.equal((await card(mac)).trial, false);
  await waitFor(async () => (await alerts())[0]?.title === "Teste virou cliente pagante!"); assert.equal((await alerts())[0].title, "Teste virou cliente pagante!");
  assert.match(await say("5"), /vence em/); // segue como cliente normal
});

test("TV: oferece assinar durante o teste e cobra pelo QR", async () => {
  await say("1"); const c = S.customers.at(-1); const d = await tv(c); assert.ok(d.token, "sem sessão da TV");
  const o = await call("/client/renew/offer", "GET", null, d.token); assert.equal(o.status, 200, JSON.stringify(o.body)); assert.equal(o.body.visible, true); assert.match(o.body.title, /Gostou do teste/); assert.match(o.body.message, /vai até/); assert.equal(o.body.options.length, 2);
  const q = await call("/client/renew", "POST", { option: 0 }, d.token); assert.equal(q.status, 200, JSON.stringify(q.body)); assert.equal((await pay()).line, "renewed"); assert.equal(c.is_trial, "NO");
});

test("painel já apagou o teste: cobra, cria a lista oficial e ela entra na TV", async () => {
  await say("1"); const c = S.customers.at(-1); const d = await tv(c); c.deleted_at = new Date().toISOString(); c.password = "apagada";
  await say("5"); assert.match(await say("1"), /PIXCOPIA/); assert.equal((await pay()).line, "renewed"); const nova = S.customers.at(-1); assert.notEqual(nova.username, c.username); assert.equal(nova.is_trial, "NO"); assert.equal((await card(d.mac)).trial, false);
});

test("painel não consegue oficializar nem criar outra: não cobra e chama a revenda", async (t0) => {
  const [{ id }] = (await call("/revenda-pro/panels")).body.panels; const packs = (p) => call(`/revenda-pro/panels/${id}`, "PATCH", { config: { type: "sigma", packages: { 1: p } } }); assert.equal((await packs("SUMIU")).status, 200); t0.after(() => packs("Pk1A"));
  await say("1"); const c = S.customers.at(-1); const d = await tv(c); c.deleted_at = new Date().toISOString(); // o painel já apagou o teste
  await say("5"); const t = await say("1"); assert.match(t, /Chamei o atendente/); assert.equal(pays.length, 0);
  assert.match((await alerts())[0].message, new RegExp(`Usuário do teste: ${c.username}.*não encontrou`));
  const q = await call("/client/renew", "POST", { option: 0 }, d.token); assert.equal(q.status, 422); assert.match(q.body.error?.message || q.body.message, /avisamos a sua revenda/); assert.equal(pays.length, 0);
});

test("teste antigo sem ficha é reconhecido na opção 5, e a ficha da revenda não é trocada", async () => {
  await say("1"); const c = S.customers.at(-1); const d = await tv(c); await sql(`DELETE FROM reseller_clients WHERE trim(mac) = :m`, { m: d.mac });
  assert.match(await say("5"), /Escolha o período/); assert.equal((await card(d.mac)).trial, true);
  await sql(`UPDATE reseller_clients SET name = 'Nome da revenda', phone = NULL, is_trial = false WHERE trim(mac) = :m`, { m: d.mac }); await say("menu"); assert.match(await say("5"), /Nome da revenda/);
  const k = await card(d.mac); assert.equal(k.name, "Nome da revenda"); assert.equal(k.trial, false);
  from = `${from.slice(0, -4)}0001`; assert.match(await say("5"), /Me mande o \*MAC\*/); // quem não fez teste segue como antes
});
