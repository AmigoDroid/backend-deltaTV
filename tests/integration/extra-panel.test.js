// Trava de 1 painel IPTV por revenda: o extra é pago por mês à rede (Admin ou DeltaTV), nunca ao Master acima.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
Object.assign(process.env, { DATABASE_URL: process.env.DATABASE_URL_TEST, RATE_LIMIT_DISABLED: "true", PIX_PROVIDER: "mock", ALLOW_PRIVATE_SOURCES: "true" });
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword } = await import("../../src/shared/crypto.js");
const { nextDue, quote, endOfDay, extraState } = await import("../../src/modules/revenda-pro/extra-panel.policy.js");
const { remindExtras } = await import("../../src/modules/revenda-pro/extra-panel.service.js");
const { renewLine } = await import("../../src/modules/revenda-pro/panel-renew.service.js");
const { simulatePayment } = await import("../../src/modules/pix/pix.service.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0];
const password = "Only-for-local-tests-2026!"; let server, base, hash;
async function login(fields, prefix) {
  const email = `xp-${randomUUID().slice(0, 8)}@example.test`; const u = await db.AdminUser.create({ name: "Dono", email, passwordHash: hash, ...fields });
  const { accessToken } = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) }).then((r) => r.json());
  return { id: u.id, call: async (method, p, body) => { const r = await fetch(`${base}/api/v1${prefix}${p}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; } };
}
const admin = () => login({ role: "admin" }, "/admin/workspace/revenda-pro");
async function reseller(owner, parent = null) {
  const slug = `xp-${randomUUID().slice(0, 8)}`;
  const [{ id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, panel_grace_days, parent_partner_id, owner_admin_id) VALUES (:slug, :slug, now() - interval '9 days', now() + interval '200 days', 'reseller', 'master', 'paid', 3, :parent, :owner) RETURNING id`, { slug, parent, owner });
  const { call } = await login({ role: "partner", partnerId: id }, "/revenda-pro");
  return { id, call, add: (name) => call("POST", "/panels", { name, config: { type: "custom", url: "http://127.0.0.1:9/renovar?user={username}&meses={months}" } }), panels: async () => (await call("GET", "/panels")).body };
}
const old = (r, name) => sql(`INSERT INTO iptv_panels(partner_id, name, type, config_enc, created_at) SELECT partner_id, :name, type, config_enc, created_at + interval '1 second' FROM iptv_panels WHERE partner_id=:id ORDER BY created_at LIMIT 1 RETURNING id`, { id: r.id, name });
const pixKey = (a) => a.call("PUT", "/network/payment", { method: "pix_key", pixKeyType: "email", pixKey: "dono@example.com", pixName: "DONO", pixCity: "RECIFE" });
const states = async (r) => (await r.panels()).panels.map((p) => p.billing.state);
before(async () => { server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; hash = await hashPassword(password); await sql(`DELETE FROM platform_settings WHERE key LIKE 'revenda_extra_panel:%'`); });
after(async () => { server?.close(); await sequelize.close(); });

test("contas: dia de vencimento, primeira cobrança proporcional e tolerância", () => {
  const at = (d) => new Date(`${d}T12:00:00-03:00`), day = (d) => d.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
  assert.deepEqual([nextDue(at("2026-06-01"), 10), nextDue(at("2026-05-31"), 10), nextDue(at("2026-12-26"), 10), nextDue(at("2026-06-10"), 10)], ["2026-07-10", "2026-06-10", "2027-01-10", "2026-07-10"]);
  const q = (over, now) => { const r = quote({ dueDay: 10, priceCents: 3000, months: 1, ...over }, at(now)); return [r.amountCents, day(r.until)]; };
  assert.deepEqual(q({}, "2026-05-31"), [1000, "2026-06-10"]); // 10 de 30 dias
  assert.deepEqual(q({ months: 3 }, "2026-05-31"), [7000, "2026-08-10"]);
  assert.deepEqual(q({ until: endOfDay("2026-06-10"), active: true, months: 2 }, "2026-06-08"), [6000, "2026-08-10"]); // em dia: mês cheio, do vencimento
  assert.deepEqual(q({ until: endOfDay("2026-06-10"), active: true }, "2026-06-12"), [3000, "2026-07-10"]); // na tolerância não ganha dia grátis
  assert.deepEqual(q({ until: endOfDay("2026-06-10"), active: true, dueDay: 25 }, "2026-06-01"), [1500, "2026-06-25"]); // a rede mudou o dia: acerta proporcional
  const s = (until, now) => extraState({ index: 1, charging: true, pending: false, until: endOfDay(until), graceDays: 3 }, at(now));
  assert.deepEqual([s("2026-06-10", "2026-06-10"), s("2026-06-10", "2026-06-13"), s("2026-06-10", "2026-06-14")], ["active", "late", "suspended"]);
});
test("sem valor definido: 1 painel por revenda, e quem já tinha mais segue igual", async () => {
  const a = await admin(), r = await reseller(a.id); assert.equal((await r.add("Um")).status, 201); assert.equal((await r.add("Dois")).body.code, "EXTRA_PANEL_BLOCKED");
  await old(r, "Antigo"); assert.deepEqual(await states(r), ["included", "free"]); assert.equal((await r.panels()).extra.canAdd, false);
  assert.equal((await a.call("PUT", "/extra-panels", { priceCents: 2000, dueDay: 10, graceDays: 3 })).body.code, "PAYMENT_NOT_CONFIGURED");
});
test("revenda abaixo de um Master paga a rede dela, com valor próprio de cada rede", async () => {
  const x = await admin(), y = await admin(); await pixKey(x); await pixKey(y); assert.equal((await x.call("PUT", "/extra-panels", { priceCents: 3000, dueDay: 10, graceDays: 3 })).status, 200); await y.call("PUT", "/extra-panels", { priceCents: 4500, dueDay: 20, graceDays: 0 });
  const master = await reseller(x.id), r = await reseller(x.id, master.id), other = await reseller(y.id); await sql(`INSERT INTO revenda_pro_networks(network_id, payment_method, pix_key_type, pix_key, pix_name, pix_city) VALUES(:id,'pix_key','email','master@example.com','MASTER','RECIFE')`, { id: master.id });
  await r.add("Um"); await other.add("Um"); assert.equal((await other.panels()).extra.priceCents, 4500); assert.equal((await r.panels()).extra.priceCents, 3000);
  const made = await r.add("Dois"); assert.equal(made.status, 201, JSON.stringify(made.body)); assert.equal(made.body.billing.state, "pending"); assert.equal((await r.add("Três")).body.code, "EXTRA_PANEL_PENDING");
  assert.equal((await r.call("POST", `/panels/${made.body.id}/renewal/preview`, { username: "ana", months: 1 })).body.code, "PANEL_SUSPENDED"); // não usa antes de pagar
  const first = (await r.panels()).panels[0]; assert.equal((await r.call("POST", `/panels/${first.id}/pay`, { months: 1 })).body.code, "PANEL_NOT_EXTRA");
  const pay = await r.call("POST", `/panels/${made.body.id}/pay`, { months: 1 }); assert.equal(pay.status, 201, JSON.stringify(pay.body)); assert.equal(pay.body.payeeName, "DONO"); assert.equal(pay.body.amountCents, made.body.billing.next.amountCents);
  const [order] = await sql(`SELECT * FROM revenda_pro_orders WHERE id=:id`, { id: pay.body.id }); assert.deepEqual([order.kind, order.network_id, order.seller_partner_id], ["panel_extra", x.id, null]);
  assert.equal((await r.call("POST", `/panels/${made.body.id}/pay`, { months: 1 })).body.id, pay.body.id); // duplo clique: mesmo pedido
  await r.call("POST", `/credits/charges/${pay.body.id}/claim`, {}); assert.equal((await r.panels()).panels[1].billing.claimedId, pay.body.id); assert.equal((await r.call("DELETE", `/panels/${made.body.id}`)).body.code, "PANEL_PAYMENT_OPEN");
  assert.equal((await y.call("POST", `/orders/${pay.body.id}/confirm`)).status, 404); assert.equal((await y.call("POST", `/extra-panels/${made.body.id}/release`, { months: 1 })).status, 404); // a rede Y não alcança
  assert.equal((await x.call("POST", `/orders/${pay.body.id}/confirm`)).status, 200); let p = (await r.panels()).panels[1]; assert.equal(p.billing.state, "active"); assert.equal(p.billing.until, made.body.billing.next.until);
  assert.equal((await r.call("POST", `/panels/${p.id}/renewal/preview`, { username: "ana", months: 1 })).status, 200); assert.equal((await r.panels()).extra.canAdd, true);
  assert.equal(Number((await sql(`SELECT count(*) AS n FROM credit_ledger WHERE partner_id IN (:ids)`, { ids: [r.id, master.id] }))[0].n), 0); // não mexe em crédito de ninguém
  const [{ ends }] = await sql(`SELECT ends_at > now() + interval '199 days' AND ends_at < now() + interval '201 days' AS ends FROM partners WHERE id=:id`, { id: r.id }); assert.ok(ends); // nem no vencimento do painel principal
  // dois meses a mais somam depois do que já está pago
  const again = await r.call("POST", `/panels/${p.id}/pay`, { months: 2 }); assert.equal(again.body.amountCents, 6000); await x.call("POST", `/orders/${again.body.id}/confirm`); const end = new Date((await r.panels()).panels[1].billing.until); assert.ok(end - new Date(p.billing.until) > 58 * 86_400_000);
  const view = (await x.call("GET", "/extra-panels")).body; assert.deepEqual([view.summary.extras, view.summary.active, view.summary.monthlyCents], [1, 1, 3000]);
  const fin = await x.call("GET", `/finance?from=2020-01-01&to=2099-01-01`); assert.equal(fin.status, 200, JSON.stringify(fin.body).slice(0, 200));
});
test("quem já tinha painel extra ganha prazo; depois vence, avisa, pausa e volta ao pagar", async () => {
  const a = await admin(), r = await reseller(a.id); await pixKey(a); await r.add("Um"); const [{ id }] = await old(r, "Antigo");
  await a.call("PUT", "/extra-panels", { priceCents: 3000, dueDay: 15, graceDays: 2 }); let p = (await r.panels()).panels[1]; assert.equal(p.billing.state, "active"); assert.ok(new Date(p.billing.until) - Date.now() > 9 * 86_400_000);
  const [dns] = await sql(`INSERT INTO partner_providers(partner_id, name, base_url, panel_id) VALUES(:p, 'D', 'http://dns.example.com', :id) RETURNING id`, { p: r.id, id });
  const late = (days) => sql(`UPDATE iptv_panels SET extra_paid_until = now() - (:days * interval '1 day') WHERE id=:id`, { id, days });
  const titles = async () => { await remindExtras(); await remindExtras(); await new Promise((x) => setTimeout(x, 200)); return (await sql(`SELECT title FROM panel_alerts WHERE partner_id=:id ORDER BY created_at, title`, { id: r.id })).map((x) => x.title); };
  await late(-2); assert.match((await titles()).at(-1), /vence em/); await late(1); assert.deepEqual((await states(r))[1], "late"); assert.match((await titles()).at(-1), /venceu/);
  await late(5); assert.deepEqual((await states(r))[1], "suspended"); const all = await titles(); assert.match(all.at(-1), /pausado/); assert.equal(all.length, 4); // um aviso por situação
  const out = await renewLine(r.id, dns.id, { username: "ana", months: 1 }); assert.equal(out.status, "manual"); assert.match(out.reason, /pausado/); // o Pix do cliente não se perde: a revenda é chamada
  assert.equal((await r.call("PATCH", `/panels/${id}`, { name: "Novo nome" })).status, 200);
  const pay = await r.call("POST", `/panels/${id}/pay`, { months: 1 }); await a.call("POST", `/orders/${pay.body.id}/confirm`); assert.deepEqual((await states(r))[1], "active");
  // cortesia do dono da rede e remoção do primeiro: o extra vira o incluído
  await late(5); assert.equal((await a.call("POST", `/extra-panels/${id}/release`, { months: 1 })).status, 200); assert.equal((await states(r))[1], "active"); await r.call("DELETE", `/panels/${(await r.panels()).panels[0].id}`); assert.deepEqual(await states(r), ["included"]);
  await a.call("PUT", "/extra-panels", { priceCents: null, dueDay: 15, graceDays: 2 }); assert.equal((await r.add("Outro")).body.code, "EXTRA_PANEL_BLOCKED");
});
test("rede DeltaTV pelo Pix da plataforma; painel removido antes de o pagamento cair", async () => {
  const boss = await login({ role: "superadmin" }, "/admin/revenda-pro"); const set = await boss.call("PUT", "/extra-panels", { priceCents: 2500, dueDay: 5, graceDays: 3 }); assert.equal(set.status, 200, JSON.stringify(set.body));
  const r = await reseller(null); await r.add("Um"); const two = (await r.add("Dois")).body; const pay = await r.call("POST", `/panels/${two.id}/pay`, { months: 1 }); assert.deepEqual([pay.status, pay.body.kind, pay.body.method], [201, "panel_extra", "platform"], JSON.stringify(pay.body));
  await simulatePayment(pay.body.id, { type: "system", id: null }); assert.equal((await states(r))[1], "active"); assert.equal((await r.call("GET", `/credits/charges/${pay.body.id}`)).body.kind, "panel_extra");
  const three = (await r.add("Três")).body, late = await r.call("POST", `/panels/${three.id}/pay`, { months: 1 }); await r.call("DELETE", `/panels/${three.id}`); const before = (await r.panels()).panels[1].billing.until;
  await simulatePayment(late.body.id, { type: "system", id: null }); assert.ok(new Date((await r.panels()).panels[1].billing.until) > new Date(before)); // vale para o outro extra
  assert.deepEqual((await boss.call("GET", "/extra-panels")).body.rows.filter((x) => x.partnerId === r.id).map((x) => x.state), ["active"]);
  await boss.call("PUT", "/extra-panels", { priceCents: null, dueDay: 5, graceDays: 3 });
});
test("conta criada pelo link da rede paga essa rede (DeltaTV e Admin) no Mercado Pago e na InfinitePay, e confirma sozinha", async () => {
  const { registerByInvite } = await import("../../src/modules/revenda-pro/invite.service.js"); const { DELTATV_NETWORK } = await import("../../src/modules/revenda-pro/network.service.js"); const { encryptSecret } = await import("../../src/shared/crypto.js");
  const real = globalThis.fetch, charges = new Map(), json = (x) => new Response(JSON.stringify(x), { status: 200, headers: { "content-type": "application/json" } });
  globalThis.fetch = async (url, o = {}) => {
    const u = String(url), who = String(o.headers?.Authorization || "").replace("Bearer ", "");
    if (u.includes("infinitepay.io/links")) { const b = JSON.parse(o.body); charges.set(b.order_nsu, { handle: b.handle, cents: b.items[0].price }); return json({ url: `https://checkout.infinitepay.io/${b.handle}` }); }
    if (u.includes("infinitepay.io/payment_check")) { const b = JSON.parse(o.body), c = charges.get(b.order_nsu); return json({ success: c.handle === b.handle, paid: c.handle === b.handle, amount: c.cents, paid_amount: c.cents }); }
    if (u.includes("api.mercadopago.com")) {
      if (o.method === "POST") { const b = JSON.parse(o.body), id = String(charges.size + 1000); charges.set(id, { who, b }); return json({ id, status: "pending", transaction_amount: b.transaction_amount, external_reference: b.external_reference, point_of_interaction: { transaction_data: { qr_code: "pix", qr_code_base64: "eA==" } } }); }
      const id = u.split("/").pop(), c = charges.get(id); return c?.who === who ? json({ id, status: "approved", transaction_amount: c.b.transaction_amount, external_reference: c.b.external_reference, date_approved: new Date().toISOString() }) : new Response("{}", { status: 404 });
    }
    return real(url, o);
  };
  try {
    const boss = await login({ role: "superadmin" }, "/admin/revenda-pro"), adm = await admin();
    for (const [networkId, who, name] of [[DELTATV_NETWORK, boss, "DELTA"], [adm.id, adm, "ADM"]]) for (const method of ["mercadopago", "infinitepay"]) {
      await sql(`INSERT INTO revenda_pro_networks(network_id, payment_method, mp_token_enc, ip_handle) VALUES(:networkId, :method, :enc, :handle) ON CONFLICT (network_id) DO UPDATE SET payment_method=:method, mp_token_enc=:enc, ip_handle=:handle`, { networkId, method, enc: encryptSecret(`TOKEN-${name}`), handle: `loja${name}` });
      assert.equal((await who.call("PUT", "/extra-panels", { priceCents: 2000, dueDay: 10, graceDays: 3 })).status, 200); await who.call("POST", "/network/invite"); const token = (await who.call("GET", "/network")).body.inviteUrl.split("convite=")[1];
      const email = `lk-${randomUUID().slice(0, 8)}@example.test`; await registerByInvite({ token, contactName: "Conta nova", email, phone: "85999990000", password }, {});
      const { accessToken } = await real(`${base}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) }).then((r) => r.json());
      const call = async (m, p, body) => { const r = await real(`${base}/api/v1/revenda-pro${p}`, { method: m, headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
      const paid = async (r) => { assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.method, method); if (method === "infinitepay") { assert.match(r.body.payUrl, new RegExp(`loja${name}$`)); await call("POST", `/credits/charges/${r.body.id}/verify`, { transactionNsu: "t1", slug: "s1" }); } const now = await call("GET", `/credits/charges/${r.body.id}`); assert.equal(now.body.status, "paid", `${name} ${method} ${r.body.kind}`); };
      await paid(await call("POST", "/credits", { credits: 1, kind: "monthly" })); await paid(await call("POST", "/credits", { credits: 2, kind: "credits" })); assert.equal((await call("GET", "/me")).body.credits, 2);
      const add = (n) => call("POST", "/panels", { name: n, config: { type: "custom", url: "http://127.0.0.1:9/r?user={username}&meses={months}" } }); await add("Um"); const two = await add("Dois"); await paid(await call("POST", `/panels/${two.body.id}/pay`, { months: 1 })); assert.equal((await call("GET", "/panels")).body.panels[1].billing.state, "active");
    }
  } finally { globalThis.fetch = real; await sql(`DELETE FROM revenda_pro_networks WHERE network_id=:id`, { id: DELTATV_NETWORK }); await sql(`DELETE FROM platform_settings WHERE key='revenda_extra_panel:deltatv'`); }
});
