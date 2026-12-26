// Sino do Revenda Pro: limpar esconde comunicados e avisos automáticos, só da própria revenda, e eles não voltam.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true";
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword } = await import("../../src/shared/crypto.js");
const { alertPartner } = await import("../../src/modules/notifications/alerts.service.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0];
const password = "Only-for-local-tests-2026!"; let server, base, one, two, campaign;
async function reseller() {
  const slug = `av-${randomUUID().slice(0, 8)}`, email = `${slug}@example.test`;
  const [{ id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, panel_grace_days) VALUES (:slug, :slug, now() - interval '9 days', now() + interval '30 days', 'reseller', 'master', 'paid', 3) RETURNING id`, { slug });
  await db.AdminUser.create({ role: "partner", partnerId: id, name: "Dono", email, passwordHash: await hashPassword(password) });
  const login = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) }).then((r) => r.json());
  const call = async (method, p, body) => { const r = await fetch(`${base}/api/v1/revenda-pro/notifications${p}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${login.accessToken}` }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  return { id, call, list: async () => { const { body } = await call("GET", ""); return [body.data.map((n) => n.title), body.unread]; } };
}
const trial = (r, name) => sql(`INSERT INTO reseller_clients(partner_id, mac, name, is_trial, trial_ends_at) VALUES(:id, :mac, :name, true, now() - interval '1 hour')`, { id: r.id, name, mac: randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase().match(/../g).join(":") });
before(async () => { server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; one = await reseller(); two = await reseller();
  const boss = await db.AdminUser.create({ role: "superadmin", name: "DeltaTV", email: `av-${randomUUID().slice(0, 8)}@example.test`, passwordHash: "x" });
  campaign = async (title) => { const id = randomUUID(); await db.NotificationCampaign.create({ id, senderId: boss.id, title, message: "Texto do aviso", severity: "info" }); await db.PartnerNotification.bulkCreate([one, two].map((p) => ({ partnerId: p.id, campaignId: id, senderId: boss.id, batchId: id }))); }; });
after(async () => { server?.close(); await sequelize.close(); });

test("limpa os dois tipos, só da própria conta, e os automáticos não voltam", async () => {
  await campaign("Comunicado 1"); await trial(one, "João"); await alertPartner(one.id, { title: "Pagamento", message: "Recebido", key: "pg:1" });
  const [titles, unread] = await one.list(); assert.deepEqual([...titles].sort(), ["Comunicado 1", "Pagamento", "Teste grátis acabou"]); assert.equal(unread, 3);
  const upTo = (await one.call("GET", "")).body.data[0].createdAt;
  await new Promise((r) => setTimeout(r, 5)); await alertPartner(one.id, { title: "Chegou agora", message: "Não estava na tela" });
  assert.equal((await one.call("POST", "/clear", { upTo })).status, 200); assert.deepEqual(await one.list(), [["Chegou agora"], 1]);
  assert.deepEqual(await two.list(), [["Comunicado 1"], 1]);
  assert.equal((await one.call("POST", "/clear", {})).status, 200); assert.deepEqual(await one.list(), [[], 0]);
  assert.equal(await alertPartner(one.id, { title: "Pagamento", message: "Recebido", key: "pg:1" }), false); assert.deepEqual(await one.list(), [[], 0]); // o mesmo aviso não se repete
  await new Promise((r) => setTimeout(r, 5)); await campaign("Comunicado 2"); await trial(one, "Maria"); const next = await one.list(); assert.deepEqual([...next[0]].sort(), ["Comunicado 2", "Teste grátis acabou"]); assert.equal(next[1], 2);
  assert.equal((await one.call("POST", "/clear", { upTo: "2020-01-01T00:00:00.000Z" })).status, 200); assert.equal((await one.list())[1], 2); // data antiga não desfaz a limpeza anterior
  assert.equal((await sql(`SELECT count(*)::int AS n FROM notification_campaigns c JOIN partner_notifications n ON n.campaign_id=c.id WHERE n.partner_id=:id`, { id: one.id }))[0].n, 2); // o envio da DeltaTV continua registrado
});
