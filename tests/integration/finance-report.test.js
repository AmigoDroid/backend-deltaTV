// Balanço financeiro: quem pagou, quem recebeu, mês a mês, sem contar duas vezes e sem um Admin ver o outro.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
Object.assign(process.env, { DATABASE_URL: process.env.DATABASE_URL_TEST, RATE_LIMIT_DISABLED: "true" });
const { createApp } = await import("../../src/app.js"); const db = await import("../../src/db/models/index.js"); const { hashPassword } = await import("../../src/shared/crypto.js");
const svc = await import("../../src/modules/finance-report/finance-report.service.js"); const { permanentlyDeletePartner } = await import("../../src/modules/partner-trash.service.js");
const sql = async (t, replacements = {}) => (await db.sequelize.query(t, { replacements }))[0]; const password = "Only-for-local-tests-2026!"; const ZERO = "00000000-0000-0000-0000-000000000000";
let server; let base; let root; let A; let B; let top; let sub;
const user = async (role) => {
  const u = await db.AdminUser.create({ name: `${role} ${randomUUID().slice(0, 6)}`, email: `fin-${randomUUID().slice(0, 8)}@example.test`, passwordHash: await hashPassword(password), role });
  const s = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: u.email, password, audience: "admin" }) }).then((r) => r.json());
  const get = async (p) => { const r = await fetch(`${base}/api/v1/admin${p}`, { headers: { Authorization: `Bearer ${s.accessToken}` } }); return { status: r.status, body: await r.json().catch(() => null) }; };
  return { id: u.id, name: u.name, get, bal: async (p) => { const r = await get(`${role === "admin" ? "/workspace" : ""}/balance${p}`); assert.equal(r.status, 200, `${p} ${JSON.stringify(r.body)}`); return r.body; } };
};
const partner = async (name, ownerAdminId, parentPartnerId = null) => (await db.Partner.create({ name, slug: `fr-${randomUUID().slice(0, 8)}`, contactEmail: `${randomUUID().slice(0, 6)}@x.test`, kind: "reseller", panelPlan: "paid", distributionRole: "master", ownerAdminId, parentPartnerId, startsAt: new Date(), endsAt: new Date(Date.now() + 9e8) })).id;
const order = async (network, partnerId, cents, at, { status = "paid", seller = null, credits = 10, method = "pix_key", kind = "credits" } = {}) => { const id = randomUUID(); await sql(`INSERT INTO revenda_pro_orders (id, network_id, partner_id, seller_partner_id, credits, amount_cents, method, status, kind, paid_at, created_at) VALUES (:id,:network,:partnerId,:seller,:credits,:cents,:method,:status,:kind,:at,:at)`, { id, network: network || ZERO, partnerId, seller, credits, cents, method, status, kind, at }); return id; };
const pay = (a, cents, at, status = "paid") => sql(`INSERT INTO admin_payments (admin_user_id, admin_name, amount_cents, status, provider, expires_at, paid_at, paid_amount_cents, created_at) VALUES (:a,'x',:cents,:status,'mercadopago',:at,:at,:cents,:at)`, { a: a.id, cents, at, status });
const NOV = "from=2020-11-01&to=2020-11-30"; const OCT = "from=2020-10-01&to=2020-10-31"; // meses só deste teste
before(async () => {
  server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`;
  await sql(`DELETE FROM finance_entries WHERE paid_at < '2021-01-01'`); await sql(`DELETE FROM revenda_pro_orders WHERE paid_at < '2021-01-01'`); await sql(`DELETE FROM admin_payments WHERE paid_at < '2021-01-01'`); await sql(`DELETE FROM pix_charges WHERE paid_at < '2021-01-01'`);
  [root, A, B] = [await user("superadmin"), await user("admin"), await user("admin")]; top = await partner("Loja Topo", A.id); sub = await partner("Loja Sub", A.id, top);
  await sql(`INSERT INTO admin_share_rules (admin_user_id, kind, value, effective_from) VALUES (:a,'percent',1000,'2020-01-01')`, { a: A.id });
  await order(A.id, top, 30000, "2020-11-05T15:00:00Z"); await order(A.id, top, 5000, "2020-11-20T15:00:00Z", { kind: "monthly", credits: 1, method: "mercadopago" }); await order(A.id, top, 20000, "2020-10-05T15:00:00Z");
  await order(A.id, sub, 7000, "2020-11-06T15:00:00Z", { seller: top, credits: 2 }); // entre revendas
  await order(A.id, top, 9000, "2020-12-01T02:30:00Z"); // 30/11 às 23h30 no Brasil
  await pay(A, 3000, "2020-11-10T15:00:00Z"); await pay(A, 800, "2020-11-11T15:00:00Z", "refunded");
  const direct = await partner("Direta", null); await order(null, direct, 4000, "2020-11-12T15:00:00Z", { credits: 1, method: "infinitepay" });
  await sql(`INSERT INTO pix_charges (partner_id, purpose, quantity, unit_price_cents, amount_cents, provider, status, paid_at, expires_at) VALUES (:p,'credit',5,1000,5000,'mercadopago','paid','2020-11-13T15:00:00Z',now())`, { p: direct });
});
after(async () => { server?.close(); await db.sequelize.close(); });

test("Admin: o que entrou da rede, o que pagou à DeltaTV e a conta entre os dois", async () => {
  const o = await A.bal(`/overview?${NOV}`); assert.deepEqual([o.totals.in.amount, o.totals.in.count, o.totals.in.payers, o.totals.in.credits], [44000, 3, 1, 20]);
  assert.deepEqual([o.totals.out.amount, o.totals.out.refunded, o.totals.network.amount], [3000, 800, 7000]); assert.equal(o.before.in.amount, 20000); assert.deepEqual([o.previous.from, o.previous.to], ["2020-10-01", "2020-10-31"]);
  assert.deepEqual([o.account.share, o.account.paid, o.account.balance], [4400, 3000, 6400 - 3000]); assert.deepEqual(o.categories.map((c) => [c.category, c.amount]), [["credits", 39000], ["panel", 5000]]);
  assert.deepEqual(o.methods.map((m) => [m.method, m.amount]), [["pix_key", 39000], ["mercadopago", 5000]]); assert.equal(o.top[0].name, "Loja Topo");
});
test("Superadmin: DeltaTV separada dos Admins, igual ao que o Admin vê, e uma linha por Admin", async () => {
  const o = await root.bal(`/overview?${NOV}`); assert.deepEqual([o.totals.in.amount, o.totals.in.fromAdmins, o.totals.admins.amount, o.totals.network.amount], [12000, 3000, 44000, 7000]);
  assert.deepEqual(await root.bal(`/overview?${NOV}&adminId=${A.id}`), await A.bal(`/overview?${NOV}`));
  const row = (await root.bal(`/admins?${NOV}`)).data.find((x) => x.id === A.id); assert.deepEqual([row.received, row.payers, row.share, row.paid, row.balance], [44000, 1, 4400, 3000, 3400]);
});
test("mês a mês com saldo acumulado", async () => {
  const m = (await A.bal("/months")).data; const by = (x) => m.find((r) => r.month === x); assert.deepEqual([by("2020-10").in, by("2020-10").share, by("2020-10").balance], [20000, 2000, 2000]);
  assert.deepEqual([by("2020-11").in, by("2020-11").share, by("2020-11").paid, by("2020-11").balance, by("2020-11").refunded], [44000, 4400, 3000, 3400, 0]); assert.equal(by("2020-12").balance, 3400); assert.equal(m.at(-1).month, "2020-10");
});
test("o mês a mês já traz a parte da DeltaTV na primeira abertura, sem depender de outra tela", async () => {
  await sql("DELETE FROM admin_sales WHERE admin_user_id = :a", { a: A.id }); const m = (await A.bal("/months")).data; assert.equal(m.find((r) => r.month === "2020-11").share, 4400);
});
test("extrato: quem pagou quem, com créditos, sem repetir a renovação já paga", async () => {
  const on = "2020-11-15T15:00:00Z"; const paidRenewal = await order(A.id, sub, 3000, on, { seller: top, credits: 1, kind: "renewal" });
  const renew = (key, at) => sql(`INSERT INTO reseller_panel_renewals (parent_partner_id, child_partner_id, months, ends_at, idempotency_key, created_at) VALUES (:top,:sub,1,'2021-01-15',:key,:at)`, { top, sub, key, at });
  await renew(paidRenewal, on); await renew(randomUUID(), "2020-11-16T15:00:00Z");
  await sql(`INSERT INTO revenda_credit_transfers (from_partner_id, to_partner_id, quantity, idempotency_key, created_at) VALUES (:top,:sub,4,:k,'2020-11-17T15:00:00Z')`, { top, sub, k: randomUUID() });
  const e = await A.bal(`/statement?${NOV}&pageSize=50`); assert.equal(e.meta.total, 9); const paid = e.data.find((x) => x.category === "panel" && x.toKey === `p:${top}`);
  assert.deepEqual([paid.fromName, paid.toName, paid.amountCents, paid.quantity, paid.network, paid.until?.slice(0, 10)], ["Loja Sub", "Loja Topo", 3000, 1, A.name, "2021-01-15"]);
  assert.deepEqual(e.data.filter((x) => x.kind === "credit").map((x) => [x.category, x.fromName, x.toName, x.credits]), [["transfer", "Loja Topo", "Loja Sub", 4], ["renew", "Loja Topo", "Loja Sub", 1]]);
  assert.deepEqual([e.totals.in, e.totals.out, e.totals.network], [44000, 3000, 10000]); assert.equal(e.days["2020-11-15"].amount, 3000); assert.equal(e.days["2020-11-30"].amount, 9000);
  const p = await A.bal(`/statement?${NOV}&person=p:${top}`); assert.deepEqual([p.person.name, p.totals.personPaid, p.totals.personGot], ["Loja Topo", 44000, 10000]);
  assert.equal((await A.bal(`/statement?${NOV}&method=mercadopago&flow=in`)).meta.total, 1); assert.equal((await A.bal(`/statement?${NOV}&q=100%25`)).meta.total, 0); assert.equal((await A.bal(`/statement?${NOV}&kind=credit`)).meta.total, 2); assert.equal((await A.bal(`/export?${NOV}`)).data.length, 9);
  const r = await A.bal(`/payers?${NOV}&flow=in`); assert.deepEqual([r.data[0].key, r.data[0].amount, r.data[0].count, r.data[0].credits], [`p:${top}`, 44000, 3, 20]);
  const c = await A.bal(`/credits?${NOV}`); assert.deepEqual(c.data.map((x) => [x.name, x.bought, x.boughtCents]), [["Loja Topo", 20, 39000], ["Loja Sub", 2, 7000]]);
});
test("isolamento e permissões", async () => {
  const o = await B.bal(`/overview?${NOV}`); assert.deepEqual([o.totals.in.amount, o.totals.out.amount, o.totals.network.amount], [0, 0, 0]); assert.equal((await B.bal(`/statement?${NOV}`)).meta.total, 0); assert.equal((await B.bal(`/statement?${NOV}&person=p:${top}`)).person.name, null);
  assert.equal((await B.get(`/workspace/balance/overview?${NOV}&adminId=${A.id}`)).body.totals?.in.amount ?? 0, 0); assert.equal((await A.get(`/balance/overview?${NOV}`)).status, 403); assert.equal((await A.get(`/balance/admins?${NOV}`)).status, 403);
  assert.equal((await (await user("support")).get(`/balance/overview?${NOV}`)).status, 403); assert.equal((await root.get(`/balance/overview?from=2020-12-01&to=2020-11-01`)).status, 400);
});
test("conta apagada de vez: o balanço não muda; devolvido sai do total e continua no histórico", async () => {
  const lone = await partner("Some Depois", A.id); await order(A.id, lone, 6000, "2020-10-09T15:00:00Z"); assert.equal((await A.bal(`/overview?${OCT}`)).totals.in.amount, 26000);
  await db.Partner.update({ status: "deleted" }, { where: { id: lone } }); const slug = (await db.Partner.findByPk(lone)).slug;
  await permanentlyDeletePartner(lone, { phrase: "EXCLUIR DEFINITIVAMENTE", reason: "teste do livro financeiro", confirmSlug: slug, purgeFinancialHistory: true }, { id: root.id, role: "superadmin", type: "user", name: root.name });
  assert.equal(await db.Partner.count({ where: { id: lone } }), 0); assert.equal((await A.bal(`/overview?${OCT}`)).totals.in.amount, 26000); const kept = (await A.bal(`/statement?${OCT}&q=Some`)).data[0]; assert.deepEqual([kept.fromName, kept.fromEmail], ["Some Depois", null]);
  await sql(`UPDATE pix_charges SET status='refunded' WHERE paid_at < '2021-01-01'`); const o = await root.bal(`/overview?${NOV}`); assert.deepEqual([o.totals.in.amount, o.totals.in.refunded], [7000, 5800]); await Promise.all([svc.sync(), svc.sync()]);
});
test("comparação com o período anterior", () => {
  const p = (a, b, t) => { const r = svc.previousPeriod(a, b, t); return `${r.from} ${r.to} ${r.partial}`; };
  assert.equal(p("2026-12-01", "2026-12-31", "2026-12-26"), "2026-11-01 2026-11-26 true"); assert.equal(p("2026-03-01", "2026-03-31", "2026-03-30"), "2026-02-01 2026-02-28 true"); assert.equal(p("2026-11-01", "2026-11-30", "2026-12-26"), "2026-10-01 2026-10-31 false");
  assert.equal(p("2026-01-01", "2026-12-31", "2026-12-26"), "2025-01-01 2025-12-26 true"); assert.equal(p("2026-12-10", "2026-12-12", "2026-12-26"), "2026-12-07 2026-12-09 false");
});
