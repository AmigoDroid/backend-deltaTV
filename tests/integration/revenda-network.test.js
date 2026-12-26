// Revenda Pro no admin: tamanho da rede, degraus, situação e movimento de cada conta.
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
const password = "Only-for-local-tests-2026!"; let server, base, root, admin, other;
async function staff(role) {
  const email = `rn-${randomUUID().slice(0, 8)}@example.test`; const u = await db.AdminUser.create({ name: "Dono da rede", email, passwordHash: await hashPassword(password), role });
  const login = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) }).then((r) => r.json());
  const post = async (p, body) => { const r = await fetch(`${base}/api/v1/admin/${role === "admin" ? "workspace/" : ""}revenda-pro${p}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${login.accessToken}` }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  return { id: u.id, post, get: async (p) => { const r = await fetch(`${base}/api/v1/admin/${role === "admin" ? "workspace/" : ""}revenda-pro${p}`, { headers: { Authorization: `Bearer ${login.accessToken}` } }); return { status: r.status, body: await r.json() }; } };
}
async function account(name, parent = null, { plan = "paid", days = 60, status = "active", role = "master", owner = admin.id, credits = 0, clients = 0, tvs = 0, online = 0 } = {}) {
  const [{ id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, panel_grace_days, parent_partner_id, owner_admin_id, status) VALUES (:name, :s, now() - interval '90 days', now() + (:days * interval '1 day'), 'reseller', :role, :plan, 3, :parent, :owner, :status) RETURNING id`, { name, s: `rn-${randomUUID().slice(0, 8)}`, days, role, plan, parent, owner, status });
  await sql(`INSERT INTO credit_wallets(partner_id, balance) VALUES(:id, :credits)`, { id, credits });
  const mac = () => randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase().match(/../g).join(":");
  for (let i = 0; i < clients; i += 1) await sql(`INSERT INTO reseller_clients(partner_id, mac, name) VALUES(:id, :mac, 'Cliente')`, { id, mac: mac() });
  for (let i = 0; i < tvs; i += 1) { const m = mac(); const d = await db.Device.create({ mac: m, lastSeenAt: i < online ? new Date() : null }); await db.Activation.create({ deviceId: d.id, mac: m, partnerId: id }); }
  return id;
}
let A, B, C, D, E, F;
before(async () => {
  server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`;
  root = await staff("superadmin"); admin = await staff("admin"); other = await staff("admin");
  // A ─ B ─ D ─ E   e   A ─ C;  F é outra rede do mesmo admin
  A = await account("Ana", null, { credits: 10, clients: 1, tvs: 1 }); B = await account("Bia", A, { credits: 5, clients: 2, tvs: 3, online: 2 }); C = await account("Caio", A, { plan: "trial", days: 2 });
  D = await account("Duda", B, { days: -1, credits: 7 }); E = await account("Edu", D, { days: -30, tvs: 2, online: 1 }); F = await account("Fabi", null, { status: "blocked" });
  await account("Apagada", A, { status: "deleted", clients: 5 }); await account("De fora", null, { owner: other.id });
  await sql(`INSERT INTO revenda_pro_orders(id, network_id, partner_id, seller_partner_id, credits, amount_cents, method, status, kind, paid_at) VALUES
    (gen_random_uuid(), :n, :a, NULL, 20, 20000, 'pix_key', 'paid', 'credits', now()), (gen_random_uuid(), :n, :b, :a, 5, 6000, 'pix_key', 'paid', 'credits', now()),
    (gen_random_uuid(), :n, :b, :a, 9, 9900, 'pix_key', 'paid', 'credits', now() - interval '70 days'), (gen_random_uuid(), :n, :b, :a, 9, 9900, 'pix_key', 'pending', 'credits', NULL)`, { n: admin.id, a: A, b: B });
});
after(async () => { server?.close(); await sequelize.close(); });
const names = (r) => r.body.data.map((x) => x.name);

test("resumo da rede do admin", async () => {
  const { status, body } = await admin.get("/summary"); assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body, { total: 6, active: 2, trial: 1, late: 2, blocked: 1, clients: 3, devices: 6, online: 3, credits: 22, masters: 2, depth: 4, expiring: 1 });
  assert.equal((await other.get("/summary")).body.total, 1);
  assert.equal((await root.get(`/summary?network=${admin.id}`)).body.total, 6); assert.ok((await root.get("/summary")).body.total >= 7);
});
test("lista: topo, quem está abaixo, filtros, ordem e números da rede", async () => {
  let r = await admin.get("/accounts?parent=top&sort=network"); assert.deepEqual(names(r), ["Ana", "Fabi"]);
  const ana = r.body.data[0];
  assert.deepEqual([ana.network.resellers, ana.network.depth, ana.network.clients, ana.network.devices, ana.network.online, ana.network.credits], [4, 3, 2, 5, 3, 12]);
  assert.deepEqual(ana.network.levels.map((l) => [l.depth, l.total, l.active, l.trial, l.late]), [[1, 2, 1, 1, 0], [2, 1, 0, 0, 1], [3, 1, 0, 0, 1]]);
  assert.deepEqual(ana.month, { bought: 20, boughtCents: 20000, sold: 5, soldCents: 6000 }); assert.ok(ana.priceCents > 0 && ana.sellCents > 0);
  assert.deepEqual(names(await admin.get(`/accounts?parent=${A}&sort=name`)), ["Bia", "Caio"]);
  assert.deepEqual(names(await admin.get("/accounts?state=late&sort=expiry")), ["Edu", "Duda"]); assert.deepEqual(names(await admin.get("/accounts?state=expiring")), ["Caio"]);
  assert.deepEqual(names(await admin.get("/accounts?state=blocked")), ["Fabi"]); assert.equal((await admin.get("/accounts?q=an")).body.data[0].name, "Ana");
  assert.equal((await admin.get("/accounts")).body.meta.total, 6); assert.deepEqual(names(await admin.get("/accounts?sort=credits&pageSize=2")), ["Ana", "Duda"]);
  assert.deepEqual(names(await other.get(`/accounts?parent=${A}`)), []); // rede de outro admin
  assert.equal((await admin.get("/accounts?sort=drop")).status, 400); assert.equal((await root.get(`/accounts?network=${admin.id}&parent=top`)).body.data.length, 2);
});
test("ficha da conta: rede por degrau e caminho até o topo", async () => {
  const { body } = await admin.get(`/accounts/${E}`); assert.deepEqual(body.path.map((x) => x.name), ["Ana", "Bia", "Duda"]); assert.equal(body.network.resellers, 0);
  const b = (await admin.get(`/accounts/${B}`)).body; assert.deepEqual([b.network.resellers, b.network.depth, b.month.bought], [2, 2, 5]);
  assert.equal((await other.get(`/accounts/${B}`)).status, 404); void [C, D, F];
});
test("ícone da revenda: logo própria e foto de perfil, só para quem é dono da rede", async () => {
  const photo = `data:image/png;base64,${Buffer.from("foto").toString("base64")}`;
  const u = await db.AdminUser.create({ name: "Bia", email: `rn-${randomUUID().slice(0, 8)}@example.test`, passwordHash: "x", role: "partner", partnerId: B });
  await sql(`INSERT INTO admin_user_profiles(admin_user_id, avatar_data) VALUES(:id, :photo)`, { id: u.id, photo });
  await sql(`UPDATE partners SET panel_brand_logo=:photo, panel_brand_updated_at=now() WHERE id=:id`, { photo, id: C });
  const rows = (await admin.get(`/accounts?parent=${A}&sort=name`)).body.data; const [bia, caio] = rows;
  assert.equal(bia.icon.logoUrl, null); assert.ok(bia.icon.photo); assert.equal(caio.icon.photo, null);
  assert.equal((await fetch(base + caio.icon.logoUrl)).status, 200); assert.doesNotMatch(JSON.stringify(rows), /base64/); // a lista não carrega imagem
  assert.deepEqual((await admin.post("/photos", { ids: [B, C] })).body.data, [{ id: B, photo: bia.icon.photo, image: photo }]);
  assert.deepEqual((await other.post("/photos", { ids: [B] })).body.data, []); assert.equal((await root.post("/photos", { ids: [B] })).body.data.length, 1);
  assert.equal((await admin.get(`/accounts/${B}`)).body.account.icon.photo, bia.icon.photo);
});
