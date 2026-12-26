// Pagamentos dos Admins à DeltaTV: Pix com valor livre, confirmação pelo Mercado Pago e extrato.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
Object.assign(process.env, { DATABASE_URL: process.env.DATABASE_URL_TEST, RATE_LIMIT_DISABLED: "true", PIX_PROVIDER: "mercadopago", MP_ACCESS_TOKEN: "TEST-token-falso", MP_WEBHOOK_SECRET: "segredo-de-teste", PUBLIC_BASE_URL: "https://api.exemplo.test" });

// Mercado Pago falso: guarda os pagamentos em memória e recebe as mesmas chamadas da API real.
const realFetch = globalThis.fetch; const mp = new Map(); let seq = Math.floor(Date.now() / 10) * 1000; let mpDown = false;
globalThis.fetch = async (url, init = {}) => {
  if (!String(url).startsWith("https://api.mercadopago.com")) return realFetch(url, init);
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  if (mpDown) return json(500, { message: "fora do ar" });
  if (init.method === "POST") {
    const b = JSON.parse(init.body); const id = ++seq;
    mp.set(String(id), { id, status: "pending", currency_id: "BRL", payment_method_id: "pix", ...b, point_of_interaction: { transaction_data: { qr_code: `000201PIX${id}`, qr_code_base64: "aW1n" } } });
    return json(201, mp.get(String(id)));
  }
  const p = mp.get(String(url).split("/").pop()); return p ? json(200, p) : json(404, {});
};
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { hashPassword } = await import("../../src/shared/crypto.js");
const { reconcile } = await import("../../src/modules/admin-payments/admin-payments.service.js");
const sql = async (t, replacements = {}) => (await db.sequelize.query(t, { replacements }))[0];
const password = "Only-for-local-tests-2026!"; let server; let base;

async function user(role) {
  const u = await db.AdminUser.create({ name: `${role} ${randomUUID().slice(0, 6)}`, email: `pay-${randomUUID().slice(0, 8)}@example.test`, passwordHash: await hashPassword(password), role });
  const s = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: u.email, password, audience: "admin" }) }).then((r) => r.json());
  assert.ok(s.accessToken, JSON.stringify(s));
  const call = async (method, p, body) => { const r = await fetch(`${base}/api/v1/admin${p}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${s.accessToken}` }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  return { id: u.id, name: u.name, call, pay: (amountCents, note) => call("POST", "/workspace/deltatv-payments", { amountCents, ...(note ? { note } : {}) }), get: (p = "") => call("GET", `/workspace/deltatv-payments${p}`) };
}
const refOf = async (id) => (await sql("SELECT provider_ref FROM admin_payments WHERE id=:id", { id }))[0].provider_ref;
const settle = async (id, over = {}) => { const ref = await refOf(id); Object.assign(mp.get(ref), { status: "approved", date_approved: new Date().toISOString() }, over); return ref; };
async function webhook(ref, secret = "segredo-de-teste") {
  const ts = String(Date.now()); const v1 = createHmac("sha256", secret).update(`id:${ref};request-id:r1;ts:${ts};`).digest("hex");
  return (await fetch(`${base}/api/v1/webhooks/pix/mercadopago?data.id=${ref}&type=payment`, { method: "POST", headers: { "Content-Type": "application/json", "x-signature": `ts=${ts},v1=${v1}`, "x-request-id": "r1" }, body: "{}" })).status;
}
const kinds = async (id) => (await sql("SELECT kind FROM admin_payment_events WHERE payment_id=:id ORDER BY id", { id })).map((e) => e.kind);
before(async () => { server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server?.close(); await db.sequelize.close(); });

test("Admin escolhe o valor, paga e tudo fica registrado uma única vez", async () => {
  const a = await user("admin");
  const r = await a.pay(15075, "Dezembro"); assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.match(r.body.qrCode, /^000201PIX/); assert.equal(r.body.amountCents, 15075); assert.equal(r.body.status, "pending");
  const sent = mp.get(await refOf(r.body.id)); assert.equal(sent.transaction_amount, 150.75); assert.equal(sent.external_reference, r.body.id); assert.equal(sent.notification_url, "https://api.exemplo.test/api/v1/webhooks/pix/mercadopago");
  assert.equal((await a.pay(15075, "Dezembro")).body.id, r.body.id, "clique duplo devolve o mesmo Pix");
  const ref = await settle(r.body.id);
  assert.equal(await webhook(ref, "segredo-errado"), 401); assert.deepEqual(await kinds(r.body.id), ["created"]);
  assert.deepEqual(await Promise.all([webhook(ref), webhook(ref), webhook(ref)]), [200, 200, 200]);
  await a.get(`/${r.body.id}`);
  const l = await a.get(""); assert.equal(l.body.totals.paid, 15075); assert.equal(l.body.totals.paidCount, 1); assert.equal(l.body.data[0].status, "paid"); assert.equal(l.body.data[0].qrCode, null);
  assert.deepEqual(await kinds(r.body.id), ["created", "paid"]);
  assert.deepEqual((await a.get("/movements")).body.data.map((e) => [e.kind, e.amountCents]), [["paid", 15075], ["created", 15075]]);
});

test("dois cliques ao mesmo tempo não geram dois Pix", async () => {
  const a = await user("admin"); const rs = await Promise.all([a.pay(900), a.pay(900), a.pay(900)]);
  assert.equal((await sql("SELECT count(*)::int n FROM admin_payments WHERE admin_user_id=:id", { id: a.id }))[0].n, 1); assert.ok(rs.some((r) => r.status === 201)); assert.ok(rs.every((r) => [201, 409].includes(r.status)));
});

test("cada Admin só vê o que é dele; visão geral só para o superadmin", async () => {
  const [a, b, root, support] = await Promise.all([user("admin"), user("admin"), user("superadmin"), user("support")]);
  const p = (await a.pay(5000)).body;
  assert.equal((await b.get(`/${p.id}`)).status, 404); assert.equal((await b.get("")).body.meta.total, 0); assert.equal((await b.get("/movements")).body.meta.total, 0);
  assert.equal((await b.get(`?adminId=${a.id}`)).body?.meta?.total ?? 0, 0);
  for (const u of [a, support]) assert.equal((await u.call("GET", "/admin-payments")).status, 403);
  assert.equal((await root.call("POST", `/workspace/deltatv-payments?adminId=${a.id}`, { amountCents: 500 })).status, 403);
  const all = await root.call("GET", `/admin-payments?adminId=${a.id}&status=pending&from=2020-01-01&to=2099-01-01`); assert.equal(all.body.data[0].adminName, a.name, JSON.stringify(all.body)); assert.equal(all.body.totals.pending, 5000);
  await settle(p.id); assert.equal((await root.call("POST", `/admin-payments/${p.id}/check`)).body.status, "paid");
  assert.equal((await root.call("GET", "/admin-payments/by-admin")).body.data.find((x) => x.adminId === a.id).paid, 5000);
  const m = await root.call("GET", `/admin-payments/movements?adminId=${a.id}&from=2020-01-01`); assert.deepEqual(m.body.data.map((e) => e.kind), ["paid", "created"]);
});

test("valores inválidos são recusados", async () => {
  const a = await user("admin");
  for (const v of [0, 99, -500, 10.5, 10_000_001, "100", null]) assert.ok([400, 422].includes((await a.pay(v)).status), String(v));
  assert.equal((await a.call("POST", "/workspace/deltatv-payments", { amountCents: 500, status: "paid" })).status >= 400, true);
});

test("valor diferente vai para conferência e só entra depois de aceito", async () => {
  const [a, root] = await Promise.all([user("admin"), user("superadmin")]); const p = (await a.pay(10000)).body;
  await webhook(await settle(p.id, { transaction_amount: 40 }));
  let l = await a.get(""); assert.equal(l.body.data[0].status, "review"); assert.equal(l.body.totals.paid, 0);
  assert.equal((await root.call("POST", `/admin-payments/${p.id}/resolve`, { note: "Conferido no extrato" })).body.status, "paid");
  assert.equal((await root.call("POST", `/admin-payments/${p.id}/resolve`, { note: "De novo" })).status, 409);
  l = await a.get(""); assert.equal(l.body.totals.paid, 4000); assert.deepEqual(await kinds(p.id), ["created", "review", "resolved"]);
});

test("webhook perdido, Pix vencido pago depois e devolução", async () => {
  const a = await user("admin");
  const lost = (await a.pay(2000)).body; await settle(lost.id); await reconcile({ limit: 5000 }); assert.deepEqual(await kinds(lost.id), ["created", "paid"]);
  const late = (await a.pay(3000)).body; mp.get(await refOf(late.id)).status = "cancelled"; await sql("UPDATE admin_payments SET expires_at=now()-interval '1 minute' WHERE id=:id", { id: late.id });
  const seen = await a.get(`/${late.id}`); assert.equal(seen.body.status, "expired"); assert.equal(seen.body.qrCode, null);
  await webhook(await settle(late.id)); assert.deepEqual(await kinds(late.id), ["created", "expired", "paid"]);
  const ref = await refOf(lost.id); mp.get(ref).status = "refunded"; await webhook(ref); await webhook(ref); assert.deepEqual(await kinds(lost.id), ["created", "paid", "refunded"]);
  const t = (await a.get("")).body.totals; assert.equal(t.paid, 3000); assert.equal(t.refunded, 2000);
});

test("Mercado Pago fora do ar: erro claro, sem Pix fantasma, e dá para tentar de novo", async () => {
  const a = await user("admin"); mpDown = true; const r = await a.pay(7000); mpDown = false;
  assert.equal(r.status, 502); assert.equal((await a.get("")).body.data[0].status, "failed"); assert.equal((await a.pay(7000)).status, 201);
});

test("excluir a conta não apaga o histórico; pagamento de fora é ignorado", async () => {
  const a = await user("admin"); const p = (await a.pay(1234)).body; await webhook(await settle(p.id));
  await sql("DELETE FROM auth_sessions WHERE admin_user_id=:id", { id: a.id }); await sql("DELETE FROM admin_users WHERE id=:id", { id: a.id });
  const [row] = await sql("SELECT admin_name, status FROM admin_payments WHERE id=:id", { id: p.id }); assert.deepEqual(row, { admin_name: a.name, status: "paid" });
  mp.set("999", { id: 999, status: "approved", payment_method_id: "pix", transaction_amount: 10, external_reference: randomUUID() }); assert.equal(await webhook("999"), 200);
});
