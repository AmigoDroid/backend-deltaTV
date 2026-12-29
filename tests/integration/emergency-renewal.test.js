// Renovação emergencial: paga direto à rede e continua no lugar; na 3ª seguida, vai para o topo com a rede dela.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.PIX_PROVIDER = "mock";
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
async function account({ plan = "paid", days = 30, parent = null, credits = 0, owner = null } = {}) {
  const s = randomUUID().slice(0, 8); const email = `po-${s}@example.test`; const name = `Conta ${s}`;
  const [{ id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, parent_partner_id, contact_email, owner_admin_id, app_renew_enabled)
    VALUES (:name, :s, now() - interval '60 days', now() + CAST(:days AS int) * interval '1 day', 'reseller', 'master', :plan, :parent, :email, :owner, false) RETURNING id`, { name, s: `po-${s}`, days, plan, parent, email, owner });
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

const pixSvc = await import("../../src/modules/pix/pix.service.js"); const manage = await import("../../src/modules/revenda-pro/manage.service.js"); const accounts = await import("../../src/modules/revenda-pro/revenda-pro.service.js");
const sys = { type: "system", id: null, name: "teste" }; const pause = () => new Promise((r) => setTimeout(r, 150));
const at = async (id) => (await sql(`SELECT parent_partner_id AS parent, owner_admin_id AS owner, panel_plan AS plan, distribution_role AS role, ends_at AS ends, ends_at > now() AS live FROM partners WHERE id = :id`, { id }))[0];
const alerts = async (id) => { await pause(); return sql(`SELECT title, message FROM panel_alerts WHERE partner_id = :id AND kind = 'network' ORDER BY created_at`, { id }); };
const view = async (c) => (await c.call("GET", "/credits")).body.emergency; const see = async (c) => { const e = await view(c); return e?.blocked ? e : null; };
// Emergenciais já pagas nos meses anteriores (uma a cada 30 dias).
const past = async (m, c, n, days = 30) => { for (let i = 1; i <= n; i += 1) await sql(`INSERT INTO pix_charges (id, partner_id, purpose, quantity, unit_price_cents, amount_cents, provider, status, expires_at, paid_at, created_at, updated_at, emergency)
  VALUES (:id, :c, 'panel', 1, 3000, 3000, 'mock', 'paid', now(), now() - CAST(:d AS int) * interval '1 day', now(), now(), CAST(:e AS jsonb))`, { id: randomUUID(), c: c.id, d: i * days, e: JSON.stringify({ from: m.id }) }); };
const attempt = (c) => c.call("POST", "/credits", { credits: 1, kind: "renewal" });
const later = (c, min = 5) => sql(`UPDATE partners SET renew_tries = jsonb_set(renew_tries, '{at}', to_jsonb(CAST(renew_tries->>'at' AS timestamptz) - CAST(:min AS int) * interval '1 minute')) WHERE id = :id`, { min, id: c.id });
const go = async (c, credits = 1) => { for (let i = 0; i < 3 && (await see(c))?.tries < 3; i += 1) { await attempt(c); await later(c); } return c.call("POST", "/credits", { credits, kind: "emergency" }); };

test("primeiras vezes: só renova 1 mês, continua na rede e o master é avisado de que não pode virar rotina", async () => {
  const ok = await account({ credits: 1 }); assert.deepEqual(await view(await account({ parent: ok.id })), { blocked: false, available: false }); // botão com cadeado
  const m = await account(); const c = await account({ days: -1, parent: m.id });
  const many = await go(c, 2); assert.equal(many.body.code, "EMERGENCY_ONE_MONTH");
  for (const [i, text] of [[1, /1ª renovação emergencial seguida\. Na 3ª, ela sai/], [2, /2ª renovação emergencial seguida\. Se acontecer de novo no próximo mês, ela sai/]]) {
    assert.equal((await see(c)).leaves, false); const o = await go(c); assert.equal(o.status, 201, JSON.stringify(o.body)); await pixSvc.simulatePayment(o.body.id, sys);
    const a = await at(c.id); assert.deepEqual([a.parent, a.live, a.plan], [m.id, true, "paid"]);
    const up = (await alerts(m.id)).filter((x) => /precisou de renovação/.test(x.title)); assert.equal(up.length, i); assert.match(up.at(-1).message, /não tinha crédito.*continua na sua rede.*não deve se repetir nem virar rotina/); assert.match(up.at(-1).message, text);
    assert.match((await alerts(c.id)).at(-1).message, /continua na rede de .*não deve virar rotina/);
    await sql(`UPDATE pix_charges SET paid_at = paid_at - interval '30 days' WHERE partner_id = :id`, { id: c.id }); await sql(`UPDATE partners SET ends_at = now() - interval '1 day' WHERE id = :id`, { id: c.id });
  }
  assert.equal((await see(c)).leaves, true); const o = await go(c); await pixSvc.simulatePayment(o.body.id, sys); assert.equal((await at(c.id)).parent, null);
});

test("renovação normal do master, ou meses sem usar, zera a contagem", async () => {
  const m = await account({ credits: 1 }); const c = await account({ days: -1, parent: m.id }); await past(m, c, 2);
  await accounts.renewPanel(m.id, { targetId: c.id, months: 1, idempotencyKey: randomUUID() }, sys); await sql(`UPDATE partners SET ends_at = now() WHERE id = :id`, { id: c.id });
  assert.equal((await see(c)).leaves, false); const d = await account({ days: -1, parent: m.id }); await past(m, d, 2, 70); assert.equal((await see(d)).leaves, false); await past(m, d, 2); assert.equal((await see(d)).leaves, true);
  const e = await account({ days: -1, parent: m.id }); await past(m, e, 6, 3); assert.equal((await see(e)).leaves, false); // várias no mesmo mês contam como uma
});

test("3ª seguida: paga à DeltaTV, vai para o topo com a rede dela e os dois são avisados uma vez", async () => {
  const m = await account(); await receives(m.id); const c = await account({ plan: "trial", days: -1, parent: m.id }); await past(m, c, 2); const kid = await account({ parent: c.id }); const grand = await account({ parent: kid.id });
  const e = await see(c); assert.deepEqual([e.reason, e.available, e.ready, e.sellerName, e.payTo, e.sellerId], ["no_credit", false, true, m.name, "DeltaTV", undefined]);
  assert.equal((await c.call("POST", "/credits", { credits: 1, kind: "emergency" })).body.code, "EMERGENCY_TRY_UPLINE");
  for (const i of [1, 2, 3]) {
    const r = await attempt(c); assert.equal(r.status, 409); assert.match(r.body.message, new RegExp(`^Seu master não pode te renovar agora\\. .*Tentativa ${i} de 3.*em 5 min`));
    await Promise.all([attempt(c), attempt(c)]); // cedo demais: não conta
    let now = await see(c); assert.deepEqual([now.tries, now.available], [i, false]); assert.ok(now.waitSeconds > 290 && now.waitSeconds <= 300);
    await later(c, 4); assert.equal((await attempt(c)).body.message.includes("em 1 min"), true); assert.equal((await see(c)).tries, i);
    if (i === 3) assert.equal((await c.call("POST", "/credits", { credits: 1, kind: "emergency" })).body.code, "EMERGENCY_TRY_UPLINE"); // 14 min: ainda não
    await later(c, 1); now = await see(c); assert.deepEqual([now.tries, now.available, now.waitSeconds], [i, i === 3, 0]);
  }
  await later(c, 24 * 60); assert.equal((await see(c)).tries, 0); // depois de um dia, começa de novo
  const warned = await alerts(m.id); assert.equal(warned.length, 1); assert.match(warned[0].message, /sem crédito.*virar rotina ela sai da sua rede/);
  const o = await go(c, 2); assert.equal(o.status, 201, JSON.stringify(o.body)); assert.equal(o.body.amountCents, 6000); assert.equal((await go(c, 2)).body.id, o.body.id);
  assert.equal((await at(c.id)).parent, m.id); // só sai com o pagamento confirmado
  await pixSvc.simulatePayment(o.body.id, sys); await pixSvc.simulatePayment(o.body.id, sys).catch(() => {});
  const a = await at(c.id); assert.deepEqual([a.parent, a.plan, a.live], [null, "paid", true]); assert.ok(new Date(a.ends) > Date.now() + 55 * 86400e3);
  assert.equal((await at(kid.id)).parent, c.id); assert.equal((await at(grand.id)).parent, kid.id);
  const up = await alerts(m.id); assert.equal(up.length, 2); assert.match(up[1].message, /não tinha crédito.*3ª renovação emergencial seguida.*removê-la da sua rede.*rede abaixo dela foi junto.*saldo de crédito/);
  const own = await alerts(c.id); assert.equal(own.length, 1); assert.match(own[0].message, new RegExp(`desvinculado da rede de ${m.name}.*topo, vinculado apenas a DeltaTV.*começa a partir da sua conta`));
  assert.equal((await m.call("GET", "/resellers")).body.data.length, 0); const me = (await c.call("GET", "/me")).body; assert.equal(me.isTop, true); assert.equal(await see(c), null);
});

test("rede de um admin com chave Pix: sai ao confirmar; recusado, fica", async () => {
  const admin = await db.AdminUser.create({ name: "Admin da Rede", email: `ad-${randomUUID().slice(0, 8)}@example.test`, passwordHash: "x", role: "admin" }); await receives(admin.id); const by = { networkId: admin.id };
  for (const [up, reason] of [[{ plan: "trial", days: 2 }, "trial"], [{ days: -10 }, "expired"]]) {
    const m = await account({ ...up, credits: 5, owner: admin.id }); const c = await account({ days: 0, parent: m.id, owner: admin.id }); await past(m, c, 2); assert.equal((await see(c)).reason, reason);
    const no = await go(c); assert.equal(no.status, 201, JSON.stringify(no.body)); await net.rejectOrder(by, no.body.id, "não caiu", sys); assert.equal((await at(c.id)).parent, m.id);
    const o = await go(c); await c.call("POST", `/credits/charges/${o.body.id}/claim`); await net.confirmOrder(by, o.body.id, sys);
    const a = await at(c.id); assert.deepEqual([a.parent, a.owner], [null, admin.id]); assert.equal(await balance(m.id), 5); assert.match((await alerts(c.id))[0].message, /vinculado apenas a Admin da Rede/);
  }
});

test("não vale quando o master pode renovar, ou para quem já está no topo; antes do dia do vencimento não conta nem libera", async () => {
  const ok = await account({ credits: 1 }); const a = await account({ days: 1, parent: ok.id }); assert.equal(await see(a), null); assert.equal((await go(a)).body.code, "EMERGENCY_NOT_NEEDED");
  const poor = await account(); const far = await account({ days: 20, parent: poor.id }); for (let k = 0; k < 4; k += 1) assert.match((await attempt(far)).body.message, /^Seu master não pode te renovar agora\. Fale com ele/);
  let f = await see(far); assert.deepEqual([f.tries, f.dueDay, f.available], [0, false, false]); assert.equal((await go(far)).body.code, "EMERGENCY_TOO_EARLY");
  // Vence hoje, no último minuto do dia em Brasília: já vale. Amanhã, no primeiro minuto: ainda não.
  const edge = (min) => sql(`UPDATE partners SET ends_at = (date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') + interval '1 day' + CAST(:min AS int) * interval '1 minute') AT TIME ZONE 'America/Sao_Paulo' WHERE id = :id`, { min, id: far.id });
  await edge(1); assert.equal((await see(far)).dueDay, false); await edge(-1); assert.equal((await see(far)).dueDay, true); assert.equal((await go(far)).status, 201);
  assert.equal(await see(poor), null); assert.equal((await go(poor)).body.code, "EMERGENCY_NOT_NEEDED");
});

test("master renovou ou admin moveu antes de o pagamento cair: soma os meses e não desfaz o lugar", async () => {
  const m = await account(); const c = await account({ days: -1, parent: m.id }); await past(m, c, 2); const o = await go(c);
  await sql(`INSERT INTO credit_wallets (partner_id, balance) VALUES (:id, 1)`, { id: m.id }); await accounts.renewPanel(m.id, { targetId: c.id, months: 1, idempotencyKey: randomUUID() }, sys);
  const before = new Date((await at(c.id)).ends); await pixSvc.simulatePayment(o.body.id, sys); const a = await at(c.id);
  assert.equal(a.parent, m.id); assert.ok(new Date(a.ends) > new Date(+before + 27 * 86400e3)); assert.equal((await alerts(m.id)).length, 1);
  const n = await account(); const d = await account({ days: -1, parent: n.id }); const p = await go(d); const other = await account(); await manage.moveAccount(d.id, { parentId: other.id }, sys);
  await pixSvc.simulatePayment(p.body.id, sys); const b = await at(d.id); assert.deepEqual([b.parent, b.live], [other.id, true]); assert.equal((await alerts(n.id)).length, 1);
});

test("já tinha pago ao master: avisa, e o Pix pendente antigo é cancelado; mover e pagar juntos não trava", async () => {
  const m = await account(); const c = await account({ days: -1, parent: m.id }); await past(m, c, 2); await order(m, c, { status: "waiting" }); const old = await order(m, c, { method: "pix_key" });
  assert.equal((await see(c)).alreadyPaid, true); const o = await go(c);
  const both = await Promise.allSettled([pixSvc.simulatePayment(o.body.id, sys), manage.moveAccount(m.id, { parentId: null }, sys)]); assert.deepEqual(both.map((x) => x.status), ["fulfilled", "fulfilled"]);
  assert.equal((await at(c.id)).parent, null); assert.equal(await status(old), "cancelled");
});

test("master comprou crédito entre as tentativas: a normal funciona; novo vencimento zera", async () => {
  const m = await account(); await receives(m.id); const c = await account({ days: 0, parent: m.id }); await attempt(c); await later(c); await attempt(c); assert.equal((await see(c)).tries, 2);
  await sql(`INSERT INTO credit_wallets (partner_id, balance) VALUES (:id, 1)`, { id: m.id }); assert.equal((await attempt(c)).status, 201); assert.equal(await see(c), null);
  await sql(`UPDATE credit_wallets SET balance = 0 WHERE partner_id = :id`, { id: m.id }); await sql(`UPDATE partners SET ends_at = ends_at + interval '1 day' WHERE id = :id`, { id: c.id }); assert.equal((await see(c)).tries, 0);
});
