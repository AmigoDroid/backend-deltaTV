// Revenda Pro: excluir uma mensagem enviada às TVs e limpar todas, sem alcançar as de outra conta.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true";
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword } = await import("../../src/shared/crypto.js");
const { claimRemoteCommandsForDevice } = await import("../../src/realtime/remote-control.service.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0];
const password = "Only-for-local-tests-2026!"; let server, base, one, two;
const mac = () => randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase().match(/../g).join(":");
async function reseller() {
  const slug = `msg-${randomUUID().slice(0, 8)}`, email = `${slug}@example.test`;
  const [{ id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, panel_grace_days) VALUES (:slug, :slug, now() - interval '9 days', now() + interval '30 days', 'reseller', 'master', 'paid', 3) RETURNING id`, { slug });
  await db.AdminUser.create({ role: "partner", partnerId: id, name: "Dono", email, passwordHash: await hashPassword(password) });
  const m = mac(), device = await db.Device.create({ mac: m, lastSeenAt: new Date() });
  const activation = await db.Activation.create({ partnerId: id, deviceId: device.id, mac: m, status: "active" });
  const login = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) }).then((r) => r.json()); assert.ok(login.accessToken, JSON.stringify(login));
  const call = async (method, p, body) => { const r = await fetch(`${base}/api/v1/revenda-pro${p}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${login.accessToken}` }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  return { id, mac: m, deviceId: device.id, call, list: async () => (await call("GET", "/broadcast")).body.data,
    all: (text) => call("POST", "/broadcast", { text, ttlMinutes: 60, requestId: randomUUID() }), single: (text) => call("POST", `/devices/${activation.id}/remote`, { type: "show-message", note: text }) };
}
before(async () => { server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; one = await reseller(); two = await reseller(); });
after(async () => { server?.close(); await sequelize.close(); });

test("lista os dois tipos, exclui uma e limpa todas só da própria conta", async () => {
  for (const r of [await one.all("Aviso geral"), await one.single("Só para você"), await two.all("De outra conta")]) assert.ok(r.status < 300, JSON.stringify(r.body));
  await one.call("POST", `/devices/${(await sql(`SELECT id FROM activations WHERE device_id=:d`, { d: one.deviceId }))[0].id}/remote`, { type: "refresh-catalog" }); // outro comando: não é mensagem
  let rows = await one.list(); assert.deepEqual(rows.map((r) => [r.text, r.single, r.waiting]), [["Só para você", true, 1], ["Aviso geral", false, 1]]); assert.equal(rows[0].mac, one.mac); assert.equal(rows[1].mac, null);
  const foreign = (await two.list())[0].id; assert.equal((await one.call("DELETE", `/broadcast/${foreign}`)).body.deleted, 0); assert.equal((await two.list()).length, 1);
  assert.deepEqual((await one.call("DELETE", `/broadcast/${rows[1].id}`)).body, { deleted: 1 }); assert.deepEqual((await one.list()).map((r) => r.text), ["Só para você"]);
  await one.all("Mais um"); assert.deepEqual((await one.call("DELETE", "/broadcast")).body, { deleted: 2 }); assert.deepEqual(await one.list(), []);
  assert.deepEqual((await claimRemoteCommandsForDevice(one.deviceId)).map((c) => c.type), ["refresh-catalog"]); // a TV não recebe mais as apagadas
  assert.equal((await two.list()).length, 1); assert.equal((await one.call("DELETE", "/broadcast/x")).status, 400);
});
