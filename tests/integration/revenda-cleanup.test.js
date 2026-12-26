// Limpeza automática das revendas vencidas: quem sai, quem fica, restauração, agenda e limite por rede.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true";
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword } = await import("../../src/shared/crypto.js");
const { runDueCleanups, runCleanup, saveCleanup, nextRunDay, isDue } = await import("../../src/modules/revenda-pro/cleanup.service.js");
const { restorePartnerFromTrash } = await import("../../src/modules/partner-trash.service.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0];
const password = "Only-for-local-tests-2026!"; let server, base, admin, other;
async function staff(role) {
  const email = `cl-${randomUUID().slice(0, 8)}@example.test`; const u = await db.AdminUser.create({ name: "Dono", email, passwordHash: await hashPassword(password), role });
  const login = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) }).then((r) => r.json());
  return { id: u.id, call: async (method, p, body) => { const r = await fetch(`${base}/api/v1/admin/workspace/revenda-pro/cleanup${p}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${login.accessToken}` }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; } };
}
async function account(name, late, { plan = "trial", parent = null, credits = 0, owner = admin.id, clients = 0, house = false } = {}) {
  const [{ id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, panel_grace_days, parent_partner_id, owner_admin_id, revenda_house) VALUES (:name, :s, now() - interval '900 days', now() - (:late * interval '1 day'), 'reseller', 'master', :plan, 3, :parent, :owner, :house) RETURNING id`, { name, s: `cl-${randomUUID().slice(0, 8)}`, late, plan, parent, owner, house });
  await sql(`INSERT INTO credit_wallets(partner_id, balance) VALUES(:id, :credits)`, { id, credits });
  for (let i = 0; i < clients; i += 1) await sql(`INSERT INTO reseller_clients(partner_id, mac, name) VALUES(:id, :mac, 'Cliente')`, { id, mac: randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase().match(/../g).join(":") });
  return id;
}
const alive = async (...ids) => Promise.all(ids.map(async (id) => (await sql(`SELECT status FROM partners WHERE id=:id`, { id }))[0].status !== "deleted"));
const rules = (over = {}) => ({ enabled: true, everyDays: 1, trialDays: 10, paidDays: 30, wipe: false, ...over });
const tomorrow = () => { const d = new Date(Date.now() + 86_400_000); d.setUTCHours(10, 0, 0, 0); return d.getTime(); }; // 7h em Brasília
before(async () => { server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; await sql(`DELETE FROM platform_settings WHERE key LIKE 'revenda_cleanup:%'`); admin = await staff("admin"); other = await staff("admin"); });
after(async () => { server?.close(); await sequelize.close(); });

test("agenda: nunca no dia em que ligou, depois a cada X dias, só após as 4h", () => {
  const at = (iso) => Date.parse(iso); const s = { enabled: true, everyDays: 7, changedAt: "2026-06-10T15:00:00Z", lastRunAt: null };
  assert.equal(nextRunDay(s), "2026-06-11"); assert.equal(nextRunDay({ ...s, enabled: false }), null); assert.equal(nextRunDay({ ...s, lastRunAt: "2026-06-11T08:00:00Z" }), "2026-06-18");
  assert.deepEqual([at("2026-06-10T23:00:00Z"), at("2026-06-11T05:00:00Z"), at("2026-06-11T07:10:00Z")].map((t) => isDue(s, t)), [false, false, true]); // 20h do mesmo dia, 2h e 4h10
});
test("desligada por padrão; mostra quem sairia, quem fica e por quê", async () => {
  const old = await account("Teste antigo", 11, { clients: 2 }), recent = await account("Teste recente", 9), paid = await account("Paga antiga", 31, { plan: "paid" }), grace = await account("Na carência", 2, { plan: "paid" });
  const rich = await account("Com crédito", 40, { credits: 3 }), up = await account("Com rede", 40, { plan: "paid" }), down = await account("Rede viva", -20, { plan: "paid", parent: up }), house = await account("Própria", 90, { plan: "paid", house: true });
  const chainTop = await account("Cadeia topo", 50), chainDown = await account("Cadeia baixo", 45, { parent: chainTop }), foreign = await account("Outra rede", 99, { owner: other.id });
  const waiting = await account("Pagou agora", 50); await sql(`INSERT INTO revenda_pro_orders(id, network_id, partner_id, credits, amount_cents, method, status, kind) VALUES (gen_random_uuid(), :n, :p, 1, 3000, 'pix_key', 'claimed', 'renewal')`, { n: admin.id, p: waiting });
  let r = await admin.call("GET", ""); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual([r.body.enabled, r.body.nextRunDay], [false, null]);
  assert.deepEqual(await runDueCleanups(tomorrow()), []);
  r = await admin.call("GET", "/preview?trialDays=10&paidDays=30"); assert.deepEqual(r.body.due.map((x) => x.name), ["Cadeia baixo", "Paga antiga", "Teste antigo", "Cadeia topo"]); assert.equal(r.body.clients, 2);
  assert.deepEqual(Object.fromEntries(r.body.kept.map((x) => [x.name, x.keep])), { "Com crédito": "credits", "Com rede": "network", "Pagou agora": "payment" });
  assert.deepEqual((await admin.call("GET", "/preview?trialDays=10")).body.due.map((x) => x.name), ["Cadeia baixo", "Teste antigo", "Cadeia topo"]); // só testes
  // ligou: não apaga nada no mesmo dia; no dia seguinte, sim
  assert.equal((await admin.call("PUT", "", rules({ trialDays: null, paidDays: null }))).body.code, "CLEANUP_EMPTY"); assert.equal((await admin.call("PUT", "", rules({ trialDays: 0 }))).status, 400);
  r = await admin.call("PUT", "", rules()); assert.equal(r.status, 200); assert.ok(r.body.nextRunDay);
  assert.deepEqual(await runDueCleanups(Date.now()), []); assert.deepEqual(await alive(old, paid), [true, true]);
  const [done] = await runDueCleanups(tomorrow()); assert.deepEqual([done.deleted, done.failed], [4, 0]);
  assert.deepEqual(await alive(old, paid, chainTop, chainDown), [false, false, false, false]);
  assert.deepEqual(await alive(recent, grace, rich, up, down, house, foreign, waiting), Array(8).fill(true));
  // dá para voltar atrás: a Lixeira devolve a conta com os clientes
  assert.equal((await sql(`SELECT count(*)::int AS n FROM reseller_clients WHERE partner_id=:old`, { old }))[0].n, 2);
  await restorePartnerFromTrash(old, { reason: "voltou a pagar" }, { role: "superadmin" }); assert.deepEqual(await alive(old), [true]);
  assert.equal((await admin.call("GET", "/preview?trialDays=10")).body.due.some((x) => x.name === "Teste antigo"), false); // restaurada não volta para a fila no dia seguinte
  r = await admin.call("GET", ""); assert.equal(r.body.history[0].deleted, 4); assert.ok(r.body.history[0].names.includes("Paga antiga")); assert.equal((await other.call("GET", "")).body.history.length, 0);
});
test("limpar agora, com exclusão dos clientes; quem renovou fica", async () => {
  await admin.call("PUT", "", rules({ enabled: false, wipe: true })); const gone = await account("Apagar já", 20, { clients: 3 }), back = await account("Renovou", 20);
  await sql(`UPDATE partners SET ends_at = now() + interval '30 days' WHERE id=:back`, { back });
  assert.equal((await admin.call("POST", "/run", {})).status, 400);
  const r = await admin.call("POST", "/run", { confirm: "APAGAR" }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(r.body.deleted >= 1); assert.equal(r.body.settings.history[0].manual, true);
  assert.deepEqual(await alive(gone, back), [false, true]); assert.equal((await sql(`SELECT count(*)::int AS n FROM reseller_clients WHERE partner_id=:gone`, { gone }))[0].n, 0);
});
test("rede DeltaTV: a regra dela não alcança a rede dos Admins", async () => {
  const mine = await account("Rede DeltaTV", 800, { owner: null }), theirs = await account("Rede de Admin", 800, { owner: other.id }); await saveCleanup(null, rules({ enabled: false, trialDays: 730, paidDays: null }), { type: "system", id: null });
  const r = await runCleanup(null); assert.equal(r.failed, 0); assert.deepEqual(await alive(mine, theirs), [false, true]);
});
test("aviso para a revenda antes de apagar", async () => {
  await admin.call("PUT", "", rules()); const soon = await account("Quase", 8); await runDueCleanups(Date.now()); await new Promise((x) => setTimeout(x, 400));
  const rows = await sql(`SELECT title FROM panel_alerts WHERE partner_id=:soon`, { soon }); assert.deepEqual(rows.map((x) => x.title), ["Sua conta pode ser apagada"]);
  assert.deepEqual(await alive(soon), [true]);
});
