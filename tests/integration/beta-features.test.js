// Usuários beta: recebem a novidade primeiro; o superadmin libera para todos, volta atrás ou desliga.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true";
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword } = await import("../../src/shared/crypto.js");
const features = await import("../../src/modules/features/features.service.js");
const registry = (await import("../../src/modules/features/registry.js")).FEATURES; for (const k of Object.keys(registry)) if (k !== "exemplo-beta") delete registry[k]; // as novidades de verdade mudam com o tempo
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0];
const password = "Only-for-local-tests-2026!"; let server, base, boss, adm, one, two;
async function login(fields, prefix) {
  const email = `bt-${randomUUID().slice(0, 8)}@example.test`; const u = await db.AdminUser.create({ name: "Dono", email, passwordHash: await hashPassword(password), ...fields });
  const { accessToken } = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) }).then((r) => r.json());
  return { id: u.id, call: async (method, p, body) => { const r = await fetch(`${base}/api/v1${prefix}${p}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; } };
}
async function reseller(owner) {
  const slug = `bt-${randomUUID().slice(0, 8)}`; const [{ id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, owner_admin_id) VALUES (:slug, :slug, now() - interval '9 days', now() + interval '30 days', 'reseller', 'master', 'paid', :owner) RETURNING id`, { slug, owner });
  return { ...(await login({ role: "partner", partnerId: id }, "/revenda-pro")), id };
}
const me = async (r) => { const { body } = await r.call("GET", "/me"); return [body.beta, body.features, body.testing.map((t) => t.key)]; };
const KEY = "exemplo-beta";
before(async () => { server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; await sql(`DELETE FROM platform_settings WHERE key='revenda_beta'`);
  boss = await login({ role: "superadmin" }, "/admin/revenda-pro"); adm = await login({ role: "admin" }, "/admin/revenda-pro"); one = await reseller(null); two = await reseller(adm.id); });
after(async () => { await sql(`DELETE FROM platform_settings WHERE key='revenda_beta'`); server?.close(); await sequelize.close(); });

test("só quem é beta vê a novidade; desligar tira de todos na hora", async () => {
  assert.deepEqual(await me(one), [false, [], []]);
  let r = await boss.call("PUT", `/beta/accounts/${two.id}`, { enabled: true }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual(r.body.accounts.map((a) => a.id), [two.id]); // conta da rede de um Admin também pode
  assert.deepEqual(await me(two), [true, [KEY], [KEY]]); assert.deepEqual(await me(one), [false, [], []]);
  await boss.call("PUT", `/beta/features/${KEY}`, { state: "off" }); assert.deepEqual(await me(two), [true, [], []]);
  await boss.call("PUT", `/beta/features/${KEY}`, { state: "beta" }); assert.deepEqual(await me(two), [true, [KEY], [KEY]]);
  await boss.call("PUT", `/beta/accounts/${two.id}`, { enabled: false }); assert.deepEqual(await me(two), [false, [], []]);
});
test("quem pode mexer e o que é recusado", async () => {
  assert.equal((await adm.call("GET", "/beta")).status, 403); assert.equal((await adm.call("PUT", `/beta/accounts/${two.id}`, { enabled: true })).status, 403);
  assert.equal((await boss.call("PUT", `/beta/features/${KEY}`, { state: "all" })).body.code, "FEATURE_DEMO"); assert.equal((await boss.call("PUT", "/beta/features/nao-existe", { state: "all" })).status, 404); assert.equal((await boss.call("PUT", "/beta/features/constructor", { state: "all" })).status, 404);
  assert.equal((await boss.call("PUT", `/beta/accounts/${randomUUID()}`, { enabled: true })).status, 404);
  const next = () => { throw new Error("passou"); }; await assert.rejects(features.requireFeature(KEY)({ user: { partnerId: one.id } }, {}, next), /ainda não está liberada/);
});
test("duas contas marcadas ao mesmo tempo não se perdem", async () => {
  await Promise.all([one, two].map((r) => boss.call("PUT", `/beta/accounts/${r.id}`, { enabled: true }))); assert.equal((await boss.call("GET", "/beta")).body.accounts.length, 2);
});
test("liberar para todos: aparece para todo mundo e avisa no sino uma vez só", async () => {
  const { FEATURES } = await import("../../src/modules/features/registry.js"); FEATURES["nova-tela"] = { title: "Tela nova", description: "Agora ficou mais fácil.", link: "#/paineis" };
  const bell = (r) => sql(`SELECT title, link FROM panel_alerts WHERE partner_id=:id AND dedupe_key='feature:nova-tela'`, { id: r.id });
  try {
    await boss.call("PUT", `/beta/accounts/${one.id}`, { enabled: false }); assert.ok(!(await me(one))[1].includes("nova-tela")); assert.ok((await me(two))[2].includes("nova-tela")); assert.equal((await bell(two)).length, 0);
    const r = await boss.call("PUT", "/beta/features/nova-tela", { state: "all", notify: true }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual(await me(one), [false, ["nova-tela"], []]); assert.deepEqual((await me(two))[2], [KEY]); // para o beta deixa de ser teste
    assert.deepEqual(await bell(one), [{ title: "Novidade: Tela nova", link: "#/paineis" }]);
    await boss.call("PUT", "/beta/features/nova-tela", { state: "beta" }); assert.deepEqual((await me(one))[1], []); await boss.call("PUT", "/beta/features/nova-tela", { state: "all", notify: true }); assert.equal((await bell(one)).length, 1);
  } finally { delete FEATURES["nova-tela"]; }
});
