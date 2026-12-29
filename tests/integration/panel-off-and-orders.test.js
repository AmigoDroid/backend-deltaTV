// Painel vencido não cobra o cliente; teste com pagamento em andamento não é apagado; pedido pago é entregue mesmo sem aviso.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true";
const sent = []; const created = []; const paidRefs = new Map(); let ipDown = false;
const srv = http.createServer((req, res) => { let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
  const send = (o, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (req.url.startsWith("/message/sendText")) { sent.push(JSON.parse(raw).text); return send({ key: { id: randomUUID() } }); }
  if (req.url.startsWith("/v1/payments") && req.method === "POST") { const b = JSON.parse(raw); created.push(b); return send({ id: created.length, status: "pending", external_reference: b.external_reference, transaction_amount: b.transaction_amount, point_of_interaction: { transaction_data: { qr_code: "PIX" } } }, 201); }
  return send({});
}); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r)); const P = `http://127.0.0.1:${srv.address().port}`;
process.env.EVOLUTION_API_URL = P; process.env.EVOLUTION_API_KEY = "k"; process.env.MP_API_BASE = P;
// Pedidos da rede falam direto com os provedores: aqui respondemos no lugar deles.
const realFetch = globalThis.fetch; const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (url, opts) => { const u = String(url);
  if (u.startsWith("https://api.mercadopago.com/v1/payments/")) { const ref = u.split("/").pop().split("?")[0]; const o = paidRefs.get(ref); return json({ id: ref, status: o ? "approved" : "pending", payment_method_id: "pix", currency_id: "BRL", external_reference: o?.id ?? "x", transaction_amount: (o?.cents ?? 0) / 100 }); }
  if (/infinitepay/.test(u)) return ipDown ? json({}, 503) : json({ success: true, paid: true, amount: 3000, paid_amount: 3000 });
  return realFetch(url, opts); };
const { createApp } = await import("../../src/app.js"); const db = await import("../../src/db/models/index.js"); const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword, encryptSecret } = await import("../../src/shared/crypto.js"); const bot = await import("../../src/modules/whatsapp/bot.service.js");
const { offerFor } = await import("../../src/modules/whatsapp/app-renew.service.js"); const net = await import("../../src/modules/revenda-pro/network.service.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0]; const password = "Only-for-local-tests-2026!"; let base; let server;
const raw = async (method, path, body, token) => { const r = await realFetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const newMac = () => { const h = randomUUID().replace(/-/g, "").toUpperCase(); return `AA:${h.slice(0, 2)}:${h.slice(2, 4)}:${h.slice(4, 6)}:${h.slice(6, 8)}:${h.slice(8, 10)}`; };
async function account({ plan = "paid", days = 30, parent = null, credits = 0 } = {}) {
  const s = randomUUID().slice(0, 8); const email = `po-${s}@example.test`; const name = `Conta ${s}`;
  const [{ id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, parent_partner_id, contact_email, app_renew_enabled)
    VALUES (:name, :s, now() - interval '60 days', now() + CAST(:days AS int) * interval '1 day', 'reseller', 'master', :plan, :parent, :email, true) RETURNING id`, { name, s: `po-${s}`, days, plan, parent, email });
  await db.AdminUser.create({ name: "Dono", email, passwordHash: await hashPassword(password), role: "partner", partnerId: id });
  if (credits) await sql(`INSERT INTO credit_wallets (partner_id, balance) VALUES (:id, :credits)`, { id, credits });
  const login = await raw("POST", "/auth/login", { email, password, audience: "partner" }); assert.equal(login.status, 200, JSON.stringify(login.body));
  return { id, name, call: (m, p, b) => raw(m, `/revenda-pro${p}`, b, login.body.accessToken) };
}
const receives = (id) => sql(`INSERT INTO revenda_pro_networks (network_id, payment_method, pix_key_type, pix_key, pix_name, pix_city) VALUES (:id, 'pix_key', 'email', 'a@b.com', 'LOJA', 'SAO LUIS')`, { id });
const row = async (id) => (await sql(`SELECT status, panel_plan AS plan, ends_at > now() AS live FROM partners WHERE id = :id`, { id }))[0];
const balance = async (id) => Number((await sql(`SELECT balance FROM credit_wallets WHERE partner_id = :id`, { id }))[0].balance);
const status = async (id) => (await sql(`SELECT status FROM revenda_pro_orders WHERE id = :id`, { id }))[0].status;
async function order(seller, buyer, o = {}) { const id = randomUUID();
  await sql(`INSERT INTO revenda_pro_orders (id, network_id, seller_partner_id, kind, partner_id, credits, amount_cents, method, status, provider_ref, mp_token_enc, ip_handle)
    VALUES (:id, :net, :seller, 'renewal', :buyer, 1, 3000, :method, :status, :ref, :token, 'loja')`, { id, net: net.DELTATV_NETWORK, seller: seller.id, buyer: buyer.id, method: o.method ?? "mercadopago", status: o.status ?? "pending", ref: o.ref ?? null, token: encryptSecret("T") }); return id; }

before(async () => { server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server?.close(); srv.close(); await sequelize.close(); });

test("robô e TV: painel vencido não cobra, nem se vencer no meio; renovado volta a cobrar", async () => {
  const a = await account({ plan: "trial", days: 2 }); const secret = "ab".repeat(16); const mac = newMac(); const phone = `55989${String(Math.random()).slice(2, 10)}`;
  const [b] = await sql(`INSERT INTO whatsapp_bots (partner_id, instance_name, webhook_secret, status, mp_token_enc, settings) VALUES (:id, :i, :secret, 'connected', :t, CAST(:v AS jsonb)) RETURNING id`,
    { id: a.id, i: a.name, secret, t: encryptSecret("T"), v: JSON.stringify({ renew: { enabled: true, prices: { 1: 3500 } } }) });
  await sql(`INSERT INTO reseller_clients (partner_id, mac, name, phone, due_date) VALUES (:id, :mac, 'Ana', :phone, current_date + 1)`, { id: a.id, mac, phone: phone.slice(2) });
  const device = await db.Device.create({ mac }); const tv = await db.Activation.create({ deviceId: device.id, mac, partnerId: a.id, status: "active" });
  const say = async (text) => { sent.length = 0; await bot.handleWebhook(b.id, secret, { event: "messages.upsert", data: { key: { remoteJid: `${phone}@s.whatsapp.net`, id: randomUUID(), fromMe: false }, message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000) } }); return sent.join("\n"); };
  const ends = (d) => sql(`UPDATE partners SET ends_at = now() + CAST(:d AS int) * interval '1 day' WHERE id = :id`, { d, id: a.id }); const n = created.length;
  assert.match(await say("5"), /Escolha o período/); assert.equal((await offerFor(tv.id)).visible, true);
  await ends(-1);
  assert.match(await say("1"), /não está disponível/); assert.match(await say("5"), /não está disponível/);
  assert.equal((await offerFor(tv.id)).visible, false); assert.equal(created.length, n);
  await ends(30); await say("5"); assert.match(await say("1"), /PIX/); assert.equal(created.length, n + 1);
});

test("limpar testes: quem avisou o Pix fica e é entregue depois; quem não pagou sai", async () => {
  const m = await account({ credits: 3 }); await receives(m.id);
  const paying = await account({ plan: "trial", days: -1, parent: m.id }); const idle = await account({ plan: "trial", days: -1, parent: m.id });
  const o = await paying.call("POST", "/credits", { credits: 1, kind: "renewal" }); assert.equal(o.status, 201, JSON.stringify(o.body));
  assert.equal((await paying.call("POST", `/credits/charges/${o.body.id}/claim`)).body.status, "claimed");
  const out = await m.call("POST", "/resellers/delete-expired-trials", { confirm: "APAGAR" });
  assert.deepEqual([out.body.deleted, out.body.kept], [1, 1]); assert.equal((await row(idle.id)).status, "deleted"); assert.equal((await row(paying.id)).status, "active");
  assert.equal((await m.call("POST", `/resellers/${paying.id}/delete`, { confirmation: paying.name })).status, 409);
  assert.equal((await m.call("POST", `/sales/${o.body.id}/confirm`, {})).status, 200); const r = await row(paying.id); assert.deepEqual([r.plan, r.live], ["paid", true]); assert.equal(await balance(m.id), 2);
});

test("recusado o Pix, a revenda em teste pode ser apagada; pedido de conta excluída não gasta crédito", async () => {
  const m = await account({ credits: 3 }); const c = await account({ plan: "trial", days: -1, parent: m.id }); const id = await order(m, c, { method: "pix_key", status: "claimed" });
  assert.equal((await m.call("POST", `/sales/${id}/reject`, { reason: "não caiu" })).status, 200);
  const del = await m.call("POST", `/resellers/${c.id}/delete`, { confirmation: c.name }); assert.equal(del.status, 200, JSON.stringify(del.body));
  const late = await m.call("POST", `/sales/${id}/confirm`, {}); assert.equal(late.status, 409); assert.equal(late.body.code, "BUYER_DELETED"); assert.equal(await balance(m.id), 3);
});

test("painel vencido: fala com a revenda de cima; o resto continua fechado", async () => {
  const m = await account(); const c = await account({ plan: "trial", days: -1, parent: m.id });
  for (const p of ["/support/upline", "/support/chat-summary", "/tickets"]) assert.equal((await c.call("GET", p)).status, 200, p);
  for (const p of ["/dashboard", "/clients", "/support/network", "/support/contacts", "/support/uplinex"]) assert.equal((await c.call("GET", p)).status, 403, p);
});

test("pedidos pagos: aviso perdido do Mercado Pago, falha da InfinitePay e espera por crédito são entregues uma vez só", async () => {
  const m = await account({ credits: 2 }); const poor = await account(); const kid = (p) => account({ plan: "trial", days: -1, parent: p.id });
  const [a, b, c, d] = [await kid(m), await kid(m), await kid(poor), await kid(m)];
  const mp = await order(m, a, { ref: "9001" }); paidRefs.set("9001", { id: mp, cents: 3000 }); const unpaid = await order(m, d, { ref: "9002" });
  const inf = await order(m, b, { method: "infinitepay" }); ipDown = true; await raw("POST", `/webhooks/revenda-pro/infinitepay/${inf}`, { transaction_nsu: randomUUID(), invoice_slug: "slug-1" }); ipDown = false; assert.equal(await status(inf), "pending");
  const wait = await order(poor, c, { status: "waiting" });
  await net.reconcileOrders(); assert.deepEqual([await status(mp), await status(inf), await status(wait), await status(unpaid)], ["paid", "paid", "waiting", "pending"]);
  assert.equal(await balance(m.id), 0); assert.equal((await row(a.id)).live, true); assert.equal((await row(b.id)).live, true); assert.equal((await row(d.id)).live, false);
  await sql(`INSERT INTO credit_wallets (partner_id, balance) VALUES (:id, 1)`, { id: poor.id }); await net.reconcileOrders(); await net.reconcileOrders();
  assert.equal(await status(wait), "paid"); assert.equal((await row(c.id)).live, true); assert.equal(await balance(poor.id), 0); assert.equal(await balance(m.id), 0);
});
