// Convidar é grátis e vale para revenda em teste; renovar quem está abaixo exige painel pago e crédito.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true";
const { createApp } = await import("../../src/app.js"); const db = await import("../../src/db/models/index.js"); const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword } = await import("../../src/shared/crypto.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0]; const password = "Only-for-local-tests-2026!"; const s = randomUUID().slice(0, 8);
let server; let base;
const call = async (path, method = "GET", body, tk) => { const r = await fetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(tk ? { Authorization: `Bearer ${tk}` } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const login = async (email) => (await call("/auth/login", "POST", { email, password, audience: "partner" })).body.accessToken;
const account = async (key, { plan = "trial", days = 2, role = "master", parent = null } = {}) => {
  const [{ id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, parent_partner_id) VALUES (:n, :g, now() - interval '9 days', now() + :d * interval '1 day', 'reseller', :r, :p, :up) RETURNING id`, { n: `Conta ${key}`, g: `${key}-${s}`, d: days, r: role, p: plan, up: parent });
  const email = `${key}-${s}@example.test`; await db.AdminUser.create({ name: key, email, passwordHash: await hashPassword(password), role: "partner", partnerId: id }); return { id, token: await login(email) };
};
const tokenOf = (url) => new URLSearchParams(url.split("?")[1]).get("convite");
before(async () => { server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server?.close(); await sequelize.close(); });

test("em teste, sem crédito: tem link, a pessoa se cadastra por ele e já pode convidar também", async () => {
  const top = await account("topo", { plan: "paid", days: 60 }); const t = await account("teste", { parent: top.id });
  const me = (await call("/revenda-pro/me", "GET", null, t.token)).body; assert.deepEqual([me.plan, me.credits, me.canCreateResellers, me.canRenewResellers], ["trial", 0, true, false]);
  const link = await call("/revenda-pro/invite", "GET", null, t.token); assert.equal(link.status, 200, JSON.stringify(link.body));
  const token = tokenOf(link.body.url); assert.equal((await call("/auth/revenda-pro/invite/verify", "POST", { token })).status, 200);
  const email = `nova-${s}@example.test`; const made = await call("/auth/revenda-pro/invite/register", "POST", { token, contactName: "Nova", email, phone: "85999990000", password }); assert.ok(made.status < 300, JSON.stringify(made.body));
  const [child] = await sql(`SELECT p.id, p.parent_partner_id AS up, p.panel_plan AS plan FROM partners p JOIN admin_users u ON u.partner_id = p.id WHERE u.email = :email`, { email }); assert.deepEqual([child.up, child.plan], [t.id, "trial"]);
  assert.equal((await call("/revenda-pro/invite", "GET", null, await login(email))).status, 200);
  assert.equal((await call("/revenda-pro/resellers", "GET", null, t.token)).body.data.length, 1);
  // Gerar outro link invalida o antigo.
  assert.equal((await call("/revenda-pro/invite/rotate", "POST", {}, t.token)).status, 200); assert.equal((await call("/auth/revenda-pro/invite/verify", "POST", { token })).status, 404);
  // Renovar e cadastrar já pago não saem de graça.
  const renew = await call(`/revenda-pro/resellers/${child.id}/renew`, "POST", { months: 1, idempotencyKey: randomUUID() }, t.token); assert.equal(renew.status, 403); assert.match(renew.body.message, /comprar créditos/);
  const add = (months) => call("/revenda-pro/resellers", "POST", { name: "Direta", email: `d${months}-${s}@example.test`, password, months }, t.token);
  assert.equal((await add(1)).status, 403); assert.equal((await add(0)).status, 201);
  // Pagou o painel, mas sem crédito: continua convidando e ainda não renova.
  await sql(`UPDATE partners SET panel_plan = 'paid', ends_at = now() + interval '30 days' WHERE id = :id`, { id: t.id });
  assert.equal((await call("/revenda-pro/invite", "GET", null, t.token)).status, 200);
  const broke = await call(`/revenda-pro/resellers/${child.id}/renew`, "POST", { months: 1, idempotencyKey: randomUUID() }, t.token); assert.ok(broke.status >= 400, "renovou sem crédito");
  assert.equal((await sql(`SELECT panel_plan AS plan FROM partners WHERE id = :id`, { id: child.id }))[0].plan, "trial");
});
const lateToken = `rv_${s}${"x".repeat(24)}`;
test("teste vencido e conta com criação bloqueada: sem convite", async () => {
  const late = await account("vencida", { days: -1 }); assert.equal((await call("/revenda-pro/invite", "GET", null, late.token)).status, 403);
  await sql(`UPDATE partners SET panel_invite_token = :k WHERE id = :id`, { k: lateToken, id: late.id }); assert.equal((await call("/auth/revenda-pro/invite/verify", "POST", { token: lateToken })).status, 404);
  const off = await account("bloq", { role: "reseller" }); const r = await call("/revenda-pro/invite", "GET", null, off.token); assert.equal(r.status, 403); assert.equal(r.body.code, "MASTER_REQUIRED");
});
