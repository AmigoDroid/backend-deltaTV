// Vendas dos Admins, regra da DeltaTV (porcentagem ou valor fixo) e saldo a pagar.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
Object.assign(process.env, { DATABASE_URL: process.env.DATABASE_URL_TEST, RATE_LIMIT_DISABLED: "true" });
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { hashPassword } = await import("../../src/shared/crypto.js");
const sql = async (t, replacements = {}) => (await db.sequelize.query(t, { replacements }))[0];
const password = "Only-for-local-tests-2026!"; let server; let base; let root;
const day = (back = 0) => new Date(Date.now() - 3 * 3600_000 - back * 86400_000).toISOString().slice(0, 10);

async function user(role) {
  const u = await db.AdminUser.create({ name: `${role} ${randomUUID().slice(0, 6)}`, email: `sale-${randomUUID().slice(0, 8)}@example.test`, passwordHash: await hashPassword(password), role });
  const s = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: u.email, password, audience: "admin" }) }).then((r) => r.json());
  const call = async (method, p, body) => { const r = await fetch(`${base}/api/v1/admin${p}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${s.accessToken}` }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  return { id: u.id, name: u.name, call, sell: (amountCents, over = {}) => call("POST", "/workspace/sales", { requestId: randomUUID(), amountCents, soldOn: day(), ...over }), sum: async () => (await call("GET", "/workspace/sales/summary")).body, list: async (q = "") => (await call("GET", `/workspace/sales${q}`)).body };
}
const rule = (a, body) => root.call("PUT", `/admin-sales/rules/${a.id}`, body);
async function partner(ownerAdminId) { return (await db.Partner.create({ name: "Cliente X", slug: `sl-${randomUUID().slice(0, 8)}`, kind: "reseller", ownerAdminId, startsAt: new Date(), endsAt: new Date(Date.now() + 9e8) })).id; }
const order = async (network, partnerId, cents, { status = "paid", seller = null, back = 0 } = {}) => { const id = randomUUID(); await sql(`INSERT INTO revenda_pro_orders (id, network_id, partner_id, seller_partner_id, credits, amount_cents, method, status, paid_at) VALUES (:id,:network,:partnerId,:seller,10,:cents,'pix_key',:status, now()-make_interval(days=>:back))`, { id, network, partnerId, seller, cents, status, back }); return id; };
before(async () => { server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; root = await user("superadmin"); });
after(async () => { server?.close(); await db.sequelize.close(); });

test("porcentagem e valor fixo por venda; regra nova não mexe no passado sem pedir", async () => {
  const a = await user("admin");
  assert.equal((await a.sell(10000)).body.shareCents, 0, "sem regra, só registra");
  assert.equal((await rule(a, { kind: "percent", value: 1050 })).status, 200);
  let r = await a.sell(9999, { customer: "João", description: "3 créditos" }); assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.shareCents, 1050); assert.equal(r.body.customer, "João");
  await rule(a, { kind: "fixed", value: 500 }); assert.equal((await a.sell(20000)).body.shareCents, 500); assert.equal((await a.sell(300)).body.shareCents, 300, "fixo não passa do valor da venda");
  let s = await a.sum(); assert.deepEqual([s.sold, s.share, s.count, s.balance], [40299, 1850, 4, 1850]);
  r = await rule(a, { kind: "percent", value: 1000, from: day(5) }); assert.equal(r.body.recalculated, 4); s = await a.sum(); assert.equal(s.share, 1000 + 1000 + 2000 + 30);
  assert.equal(r.body.history.length, 3);
});

test("vendas do Revenda Pro e da rede entram sozinhas, uma vez só, e só as do Admin", async () => {
  const [a, b] = await Promise.all([user("admin"), user("admin")]); const p = await partner(a.id);
  await rule(a, { kind: "percent", value: 2000 });
  const id = await order(a.id, p, 30000); await order(a.id, p, 7000, { status: "pending" }); await order(a.id, p, 8000, { seller: p }); await order(a.id, p, 5000, { back: 10 });
  await sql(`INSERT INTO admin_network_charges (owner_admin_id, partner_id, kind, plan_to, amount_cents, status, method, manual_reference, paid_at, expires_at) VALUES (:a,:p,'renewal','basico',10000,'paid','manual','recibo-${randomUUID()}',now(),now())`, { a: a.id, p });
  const many = await Promise.all([a.list(), a.list(), a.sum(), root.call("GET", "/admin-sales")]); assert.equal(many[0].meta.total, 3);
  let s = await a.sum(); assert.deepEqual([s.sold, s.count, s.share], [45000, 3, 8000], "venda anterior à regra não cobra");
  assert.equal((await b.sum()).sold, 0); assert.equal((await b.list(`?adminId=${a.id}`))?.meta?.total ?? 0, 0);
  await rule(a, { kind: "percent", value: 2000, from: day(15) }); assert.equal((await a.sum()).share, 9000);
  await sql("UPDATE revenda_pro_orders SET status='rejected' WHERE id=:id", { id }); s = await a.sum(); assert.deepEqual([s.sold, s.share], [15000, 3000]);
});

test("pagamento por Pix abate do saldo; devolvido não abate", async () => {
  const a = await user("admin"); await rule(a, { kind: "percent", value: 1000 }); await a.sell(100000);
  for (const [cents, status] of [[4000, "paid"], [9000, "refunded"]]) await sql(`INSERT INTO admin_payments (admin_user_id, admin_name, amount_cents, status, provider, expires_at, paid_at, paid_amount_cents) VALUES (:a,'x',:cents,:status,'mock',now(),now(),:cents)`, { a: a.id, cents, status });
  const s = await a.sum(); assert.deepEqual([s.shareTotal, s.paid, s.balance], [10000, 4000, 6000]);
  const row = (await root.call("GET", `/admin-sales/by-admin?from=${day(-1)}`)).body.data.find((x) => x.adminId === a.id); assert.deepEqual([row.sold, row.balance, row.rule.value], [0, 6000, 1000], "período filtra vendas, não o saldo");
});

test("só o superadmin define regra, cancela e vê todos; clique duplo não duplica", async () => {
  const [a, b, support] = await Promise.all([user("admin"), user("admin"), user("support")]); const requestId = randomUUID();
  const rs = await Promise.all([1, 2, 3].map(() => a.sell(5000, { requestId }))); assert.equal(new Set(rs.map((r) => r.body.id)).size, 1); assert.equal((await b.sell(5000, { requestId })).status, 409);
  for (const u of [a, support]) { assert.equal((await u.call("GET", "/admin-sales/by-admin")).status, 403); assert.equal((await u.call("PUT", `/admin-sales/rules/${a.id}`, { kind: "none" })).status, 403); assert.equal((await u.call("POST", `/admin-sales/${rs[0].body.id}/cancel`, { reason: "quero" })).status, 403); }
  assert.equal((await a.call("POST", "/workspace/sales", { requestId: randomUUID(), amountCents: 500, soldOn: day(), adminId: b.id })).status, 400);
  assert.equal((await root.call("POST", "/admin-sales", { adminId: b.id, requestId: randomUUID(), amountCents: 700, soldOn: day(2) })).status, 201); assert.equal((await b.sum()).sold, 700);
  assert.equal((await root.call("POST", `/admin-sales/${rs[0].body.id}/cancel`, { reason: "Lançado errado" })).body.status, "cancelled"); assert.equal((await root.call("POST", `/admin-sales/${rs[0].body.id}/cancel`, { reason: "de novo" })).status, 409);
  assert.equal((await a.sum()).sold, 0); assert.equal((await a.list()).data[0].cancelReason, "Lançado errado");
});

test("entradas inválidas são recusadas", async () => {
  const a = await user("admin");
  for (const v of [0, -1, 1.5, "10"]) assert.equal((await a.sell(v)).status, 400);
  assert.equal((await a.sell(100, { soldOn: day(-2) })).status, 422); assert.equal((await a.sell(100, { soldOn: "2026-02-31" })).status, 400);
  for (const r of [{ kind: "percent", value: 10001 }, { kind: "percent", value: 0 }, { kind: "fixed", value: -5 }, { kind: "outro", value: 1 }]) assert.equal((await rule(a, r)).status, 400);
  assert.equal((await rule({ id: root.id }, { kind: "percent", value: 100 })).status, 404);
});
