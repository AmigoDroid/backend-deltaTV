// Preço do crédito em degraus: regra da rede, regra do Master, lucro da revenda, preço máximo e o valor cobrado de verdade.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true";
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword } = await import("../../src/shared/crypto.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0];
const password = "Only-for-local-tests-2026!"; let server, base, root, admin;
const raw = async (method, path, body, token) => { const r = await fetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const enter = async (email, audience) => { const r = await raw("POST", "/auth/login", { email, password, ...(audience ? { audience } : {}) }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.accessToken; };
async function staff(role) {
  const email = `cs-${randomUUID().slice(0, 8)}@example.test`; const u = await db.AdminUser.create({ name: "Dono da rede", email, passwordHash: await hashPassword(password), role });
  const token = await enter(email); return { id: u.id, call: (m, p, b) => raw(m, p, b, token) };
}
async function account(parent = null, owner = admin.id) {
  const sfx = randomUUID().slice(0, 8);
  const [{ id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, parent_partner_id, owner_admin_id) VALUES (:n, :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid', :parent, :owner) RETURNING id`, { n: `Conta ${sfx}`, s: `cs-${sfx}`, parent: parent?.id ?? null, owner });
  await db.AdminUser.create({ name: "Dono", email: `cs-${sfx}@example.test`, passwordHash: await hashPassword(password), role: "partner", partnerId: id });
  const token = await enter(`cs-${sfx}@example.test`, "partner"); const call = (m, p, b) => raw(m, `/revenda-pro${p}`, b, token);
  // recebe na própria chave Pix e tem saldo para vender
  assert.equal((await call("PUT", "/receiving", { method: "pix_key", pixKeyType: "email", pixKey: `cs-${sfx}@example.test`, pixName: "Conta", pixCity: "Fortaleza" })).status, 200);
  await sql(`INSERT INTO credit_wallets(partner_id, balance) VALUES(:id, 500) ON CONFLICT (partner_id) DO UPDATE SET balance=500`, { id });
  return { id, call, price: async () => (await call("GET", "/credits")).body.priceCents, me: async () => (await call("GET", "/me")).body };
}
const S = "/admin/workspace/revenda-pro/settings"; const net = (id) => `/admin/workspace/revenda-pro/accounts/${id}/network-price`;
before(async () => { await sql(`DELETE FROM platform_settings WHERE key='revenda_panel'`); server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; root = await staff("superadmin"); admin = await staff("admin");
  assert.equal((await admin.call("PUT", "/admin/workspace/revenda-pro/network/payment", { method: "pix_key", pixKeyType: "email", pixKey: "a@example.test", pixName: "Admin", pixCity: "Fortaleza" })).status, 200); });
after(async () => { server?.close(); await sequelize.close(); });

test("regra da rede: sobe por degrau, trava no máximo e é o valor cobrado", async () => {
  const a = await account(), b = await account(a), c = await account(b), d = await account(c);
  assert.equal((await admin.call("PUT", S, { priceCents: 1000 })).status, 200);
  assert.deepEqual(await Promise.all([a, b, c, d].map((x) => x.price())), [1000, 1000, 1000, 1000]);
  let r = await admin.call("PUT", S, { stepMode: "fixed", stepValue: 200 }); assert.equal(r.body.code, "MAX_PRICE_REQUIRED");
  r = await admin.call("PUT", S, { stepMode: "fixed", stepValue: 200, maxPriceCents: 900 }); assert.equal(r.body.code, "MAX_PRICE_TOO_LOW");
  r = await admin.call("PUT", S, { stepMode: "fixed", stepValue: 200, maxPriceCents: 1500 }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(await Promise.all([a, b, c, d].map((x) => x.price())), [1000, 1200, 1400, 1500]);
  const order = await c.call("POST", "/credits", { credits: 3, kind: "credits" }); assert.equal(order.status, 201, JSON.stringify(order.body)); assert.equal(order.body.amountCents, 4200);
  assert.equal((await a.call("POST", "/credits", { credits: 3, kind: "credits" })).body.amountCents, 3000);
  const { selling } = await b.me(); assert.deepEqual([selling.canEdit, selling.costCents, selling.sellCents, selling.capCents], [false, 1200, 1400, 1500]);
  // o pedido já gerado mantém o valor quando a regra muda
  await admin.call("PUT", S, { stepMode: "percent", stepValue: 1000, maxPriceCents: 1500 });
  assert.equal(await c.price(), 1210); assert.equal((await c.call("GET", `/credits/charges/${order.body.id}`)).body.amountCents, 4200);
});

test("revenda só muda o próprio lucro quando liberada, sem passar do máximo", async () => {
  await admin.call("PUT", S, { priceCents: 1000, stepMode: "fixed", stepValue: 200, maxPriceCents: 1500, resellerPricing: false });
  const a = await account(), b = await account(a), c = await account(b);
  const put = (x, markup) => x.call("PUT", "/credits/selling", { markup });
  assert.equal((await put(a, { mode: "fixed", value: 300 })).body.code, "PRICE_LOCKED");
  assert.equal((await admin.call("PUT", net(a.id), { canPrice: true })).status, 200);
  let r = await put(a, { mode: "fixed", value: 501 }); assert.equal(r.body.code, "PRICE_ABOVE_MAX"); assert.match(r.body.message, /R\$\s5,00/);
  r = await put(a, { mode: "fixed", value: 300 }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.sellCents, 1300);
  assert.deepEqual([await b.price(), await c.price()], [1300, 1500]);
  assert.equal((await put(b, { mode: "percent", value: 100 })).body.code, "PRICE_LOCKED"); // liberar uma não libera a de baixo
  // bloqueou de novo: volta à regra da rede na hora
  await admin.call("PUT", net(a.id), { canPrice: false }); assert.equal(await b.price(), 1200);
  await admin.call("PUT", net(a.id), { canPrice: null }); await admin.call("PUT", S, { resellerPricing: true }); assert.equal(await b.price(), 1300);
  await put(a, null); assert.equal(await b.price(), 1200);
  for (const bad of [{ mode: "fixed", value: -1 }, { mode: "off", value: 1 }, { mode: "fixed", value: 1.5 }]) assert.ok((await put(a, bad)).status >= 400);
});

test("regra própria da árvore de um Master e valor combinado respeitam o máximo; rede de outro Admin não é alcançada", async () => {
  await admin.call("PUT", S, { priceCents: 1000, stepMode: "fixed", stepValue: 200, maxPriceCents: 1500 });
  const a = await account(), b = await account(a), other = await account(); const below = await account(other);
  let r = await admin.call("PUT", net(a.id), { rule: { mode: "percent", value: 5000, maxCents: 2000 } }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([await b.price(), await below.price()], [1500, 1200]);
  assert.equal((await admin.call("PUT", net(b.id), { rule: { mode: "off", value: 0, maxCents: null } })).body.code, "TOP_ONLY");
  assert.equal((await admin.call("PUT", net(a.id), { rule: { mode: "fixed", value: 100, maxCents: null } })).body.code, "MAX_PRICE_REQUIRED");
  assert.equal((await admin.call("PUT", `/admin/workspace/revenda-pro/accounts/${a.id}/price`, { priceCents: 2100 })).body.code, "PRICE_ABOVE_MAX");
  assert.equal((await admin.call("PUT", `/admin/workspace/revenda-pro/accounts/${a.id}/price`, { priceCents: 800 })).status, 200); assert.equal(await b.price(), 1200);
  await admin.call("PUT", net(a.id), { rule: null }); assert.equal(await b.price(), 1000);
  const stranger = await staff("admin"); assert.equal((await stranger.call("PUT", net(a.id), { canPrice: true })).status, 404);
  assert.ok((await a.call("PUT", `/../admin/workspace/revenda-pro/accounts/${a.id}/network-price`, { canPrice: true })).status >= 400);
});

test("quem já tem regras próprias não herda os degraus da rede DeltaTV", async () => {
  const mine = await staff("admin"); await mine.call("PUT", S, { priceCents: 1100 });
  const before = (await root.call("GET", "/admin/revenda-pro/settings")).body;
  const r = await root.call("PUT", "/admin/revenda-pro/settings", { stepMode: "fixed", stepValue: 100, maxPriceCents: 9000 }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([(await mine.call("GET", S)).body.stepMode, (await mine.call("GET", S)).body.maxPriceCents], ["off", null]);
  await root.call("PUT", "/admin/revenda-pro/settings", { stepMode: before.stepMode, stepValue: before.stepValue, maxPriceCents: before.maxPriceCents });
});

test("50 créditos: a tela e a cobrança somam o lucro, e a rede com preço próprio não usa as faixas da DeltaTV", async () => {
  const main = (await root.call("GET", "/admin/revenda-pro/settings")).body;
  await root.call("PUT", "/admin/revenda-pro/settings", { priceTiers: [{ min: 50, priceCents: 777 }] });
  const other = await staff("admin"); await sql(`INSERT INTO revenda_pro_networks(network_id, settings) VALUES(:id, '{"priceCents": 1100}')`, { id: other.id });
  assert.deepEqual((await other.call("GET", S)).body.priceTiers, []);
  await root.call("PUT", "/admin/revenda-pro/settings", { priceTiers: main.priceTiers });
  await admin.call("PUT", S, { priceCents: 1000, priceTiers: [{ min: 50, priceCents: 800 }], stepMode: "fixed", stepValue: 200, maxPriceCents: 5000, resellerPricing: true });
  const a = await account(), b = await account(a);
  await sql(`UPDATE partners SET panel_price_tiers='[{"min":50,"priceCents":800}]' WHERE id=:id`, { id: b.id });
  const buy = async (x, credits) => (await x.call("POST", "/credits", { credits, kind: "credits" })).body.amountCents;
  assert.deepEqual([await buy(b, 1), await buy(b, 49), await buy(b, 50)], [1200, 49 * 1200, 50 * 1000]);
  assert.deepEqual((await b.call("GET", "/credits")).body.priceTiers, [{ min: 50, priceCents: 1000 }]);
  await a.call("PUT", "/credits/selling", { markup: { mode: "fixed", value: 500 } });
  assert.deepEqual([await buy(b, 1), await buy(b, 50)], [1500, 50 * 1300]);
  assert.deepEqual((await a.me()).selling.tiers, [{ min: 50, costCents: 800, sellCents: 1300 }]);
});

test("a revenda monta as próprias faixas: valem na cobrança, com os limites", async () => {
  await admin.call("PUT", S, { priceCents: 1000, priceTiers: [{ min: 50, priceCents: 800 }], stepMode: "fixed", stepValue: 200, maxPriceCents: 1500, resellerPricing: true });
  const a = await account(), b = await account(a), c = await account(b);
  const put = (x, body) => x.call("PUT", "/credits/selling", body); const t = (...rows) => rows.map(([min, priceCents]) => ({ min, priceCents }));
  const buy = async (x, credits) => (await x.call("POST", "/credits", { credits, kind: "credits" })).body.amountCents / credits;
  let r = await put(a, { tiers: t([100, 900], [30, 1100]) }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.markup, r.body.sellCents, r.body.ownTiers], [null, 1200, t([30, 1100], [100, 900])]);
  assert.deepEqual(r.body.tiers.map((x) => [x.min, x.costCents, x.sellCents]), [[30, 1000, 1100], [50, 800, 1000], [100, 800, 900]]);
  assert.deepEqual([await buy(b, 1), await buy(b, 30), await buy(b, 50), await buy(b, 100)], [1200, 1100, 1000, 900]);
  assert.equal(await buy(c, 30), 1300);
  for (const [tiers, code] of [[t([30, 999]), "TIER_BELOW_COST"], [t([50, 799]), "TIER_BELOW_COST"], [t([30, 1501]), "PRICE_ABOVE_MAX"], [t([30, 1300]), "TIER_TOO_EXPENSIVE"], [t([30, 1050], [60, 1100]), "TIER_TOO_EXPENSIVE"]])
    assert.equal((await put(a, { tiers })).body.code, code, JSON.stringify(tiers));
  for (const bad of [{}, { tiers: t([30, 1100], [30, 1050]) }, { tiers: t([1, 1100]) }]) assert.equal((await put(a, bad)).status, 400);
  // muda só o lucro: as faixas ficam; e o contrário
  r = await put(a, { markup: { mode: "fixed", value: 400 } }); assert.deepEqual([r.body.sellCents, r.body.ownTiers.length], [1400, 2]);
  r = await put(a, { tiers: null }); assert.deepEqual([r.body.sellCents, r.body.ownTiers, r.body.markup.value], [1400, [], 400]);
  r = await put(a, { markup: null }); assert.deepEqual([r.body.sellCents, (await sql(`SELECT panel_markup AS m FROM partners WHERE id=:id`, { id: a.id }))[0].m], [1200, null]);
  // bloqueou: as faixas dela param de valer
  await put(a, { tiers: t([30, 1100]) }); assert.equal((await admin.call("PUT", net(a.id), { canPrice: false })).status, 200);
  assert.deepEqual([await buy(b, 30), (await put(a, { tiers: null })).body.code], [1200, "PRICE_LOCKED"]);
});
