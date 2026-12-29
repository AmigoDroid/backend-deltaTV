// Lembrete de vencimento do robô: para junto com o painel da revenda e volta quando ele é renovado.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
const sent = [];
const srv = http.createServer((req, res) => { let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
  if (req.url.startsWith("/message/sendText")) sent.push(JSON.parse(raw).text);
  res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ key: { id: randomUUID() } }));
}); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
process.env.EVOLUTION_API_URL = `http://127.0.0.1:${srv.address().port}`; process.env.EVOLUTION_API_KEY = "k";
const { sequelize } = await import("../../src/db/sequelize.js");
const { sendReminders } = await import("../../src/modules/whatsapp/renew.service.js");
const { grantMonths } = await import("../../src/modules/revenda-pro/revenda-pro.service.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0];
const made = [];

/** Revenda com robô ligado e um cliente que vence em 2 dias. `days`: vencimento do painel, contado de agora. */
async function reseller({ plan, days, grace = 0, status = "active" }) {
  const s = randomUUID().slice(0, 8); const name = `Loja ${s}`;
  const [{ id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, panel_grace_days, status)
    VALUES (:name, :s, now() - interval '60 days', now() + :days * interval '1 day', 'reseller', 'master', :plan, :grace, :status) RETURNING id`, { name, s: `lb-${s}`, days, plan, grace, status });
  made.push(id);
  await sql(`INSERT INTO whatsapp_bots (partner_id, instance_name, webhook_secret, status, settings) VALUES (:id, :i, :k, 'connected', CAST(:v AS jsonb))`,
    { id, i: `lb-${s}`, k: "ab".repeat(16), v: JSON.stringify({ renew: { enabled: true, reminder: true, reminderDays: 2, prices: { 1: 3500 } } }) });
  const h = randomUUID().replace(/-/g, "").toUpperCase();
  await sql(`INSERT INTO reseller_clients (partner_id, mac, name, phone, due_date) VALUES (:id, :mac, 'Ana', '98988887777', (now() AT TIME ZONE 'America/Fortaleza')::date + 2)`,
    { id, mac: `AA:${h.slice(0, 2)}:${h.slice(2, 4)}:${h.slice(4, 6)}:${h.slice(6, 8)}:${h.slice(8, 10)}` });
  return { id, name };
}
const run = async () => { sent.length = 0; await sendReminders({ gapMs: 0, anyHour: true }); };
const got = (r) => sent.filter((t) => t.includes(r.name)).length;
const marked = async (r) => (await sql(`SELECT renew_reminded_for AS d FROM reseller_clients WHERE partner_id = :id`, { id: r.id }))[0].d;

before(async () => { await sequelize.authenticate(); });
after(async () => { await sql(`UPDATE whatsapp_bots SET enabled = false WHERE partner_id IN (:made)`, { made }); srv.close(); await sequelize.close(); });

test("painel funcionando (teste, pago e carência): lembra uma vez", async () => {
  const live = [await reseller({ plan: "trial", days: 2 }), await reseller({ plan: "paid", days: 20 }), await reseller({ plan: "paid", days: -1, grace: 3 })];
  await run(); assert.deepEqual(live.map(got), [1, 1, 1]);
  await run(); assert.deepEqual(live.map(got), [0, 0, 0]);
});

test("painel vencido, suspenso ou bloqueado: não lembra", async () => {
  const off = [await reseller({ plan: "trial", days: -0.01, grace: 3 }), await reseller({ plan: "paid", days: -4, grace: 3 }),
    await reseller({ plan: "paid", days: 20, status: "suspended" }), await reseller({ plan: "paid", days: 20, status: "blocked" })];
  await run(); assert.deepEqual(off.map(got), [0, 0, 0, 0]);
});

test("teste vencido que renova volta a lembrar", async () => {
  const r = await reseller({ plan: "trial", days: -1 });
  await run(); assert.equal(got(r), 0); assert.equal(await marked(r), null); // não gasta o lembrete enquanto está parado
  await grantMonths(r.id, 1, { type: "system", id: null, name: "teste" });
  await run(); assert.equal(got(r), 1);
});
