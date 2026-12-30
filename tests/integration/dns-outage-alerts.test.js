// E-mail de DNS fora do ar: só depois de 5 min sem resposta, um por endereço, sem repetir.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.SMTP_HOST = "smtp.example.test"; process.env.MAIL_FROM = "Teste <t@example.test>";
const db = await import("../../src/db/models/index.js"); const { sequelize } = db; const { alertOutages, _reset } = await import("../../src/modules/provider-monitor/outage-alerts.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0];
after(() => sequelize.close());
let mails; const run = async (over = {}) => { mails = []; await alertOutages({ send: async (m) => { mails.push(m); }, ...over }); return mails.filter((m) => m.to.endsWith("@alerta.test")); };
beforeEach(async () => { _reset(); await sql(`UPDATE provider_health SET state = 'healthy', last_checked_at = now(), last_good_at = now()`); await sql(`UPDATE code_failovers SET outage_notified_at = NULL`); });
const account = async (email, alerts = true, status = "active") => {
  const p = await db.Partner.create({ name: `Conta ${email[0].toUpperCase()}`, slug: `al-${randomUUID().slice(0, 8)}`, kind: "reseller", status, contactEmail: email, startsAt: new Date(), endsAt: new Date(Date.now() + 9e8) });
  await sql(`INSERT INTO partner_service_plans (partner_id, tier, email_alerts_override) VALUES (:id, 'partner_professional', :alerts) ON CONFLICT (partner_id) DO UPDATE SET email_alerts_override = :alerts`, { id: p.id, alerts }); return p.id;
};
const dns = async (partnerId, name) => { const id = (await db.PartnerProvider.create({ partnerId, name, baseUrl: `http://${randomUUID()}.test`, playlistTemplate: "x", status: "active" })).id; await state(id, "healthy", 0); return id; };
const code = async (partnerId, providerId, pool = []) => { const c = await db.PartnerCode.create({ partnerId, providerId, code: String(Math.floor(1e7 + Math.random() * 8e7)), status: "active" }); for (const p of pool) await sql(`INSERT INTO code_server_pools (code_id, provider_id) VALUES (:c, :p)`, { c: c.id, p }); return c; };
async function state(id, st, goodMin, checkedMin = 0) { await sql(`INSERT INTO provider_health (id, provider_id, state, last_checked_at, last_good_at, last_error) VALUES (gen_random_uuid(), :id, :st, now() - :c * interval '1 min', now() - :g * interval '1 min', 'HTTP 502') ON CONFLICT (provider_id) DO UPDATE SET state = :st, last_checked_at = now() - :c * interval '1 min', last_good_at = now() - :g * interval '1 min', last_error = 'HTTP 502'`, { id, st, c: checkedMin, g: goodMin }); }

test("piscada não avisa; 5 minutos avisa uma vez, com os dois códigos no mesmo e-mail", async () => {
  const p = await account("a@alerta.test"), d = await dns(p, "NEEY 03"), one = await code(p, d), two = await code(p, d);
  for (let i = 0; i < 6; i++) await dns(p, `Bom ${i}`);
  for (const min of [0, 1, 4]) { await state(d, "down", min); assert.equal((await run()).length, 0, `${min} min`); }
  await state(d, "down", 6, 5); assert.equal((await run()).length, 0); // medição velha não vale
  await state(d, "down", 6); const [m, ...rest] = await run(); assert.equal(rest.length, 0);
  assert.equal(m.to, "a@alerta.test"); assert.equal(m.subject, "DNS fora do ar há 6 minutos: NEEY 03"); assert.ok(m.text.includes(one.code) && m.text.includes(two.code) && m.text.includes("HTTP 502")); assert.match(m.html, /codigos\/saude/);
  _reset(); assert.equal((await run()).length, 0); // continua fora: não repete
  await state(d, "healthy", 0); await run(); await state(d, "down", 6); assert.equal((await run()).length, 0); // voltou e caiu de novo em menos de 6 h
  await sql(`UPDATE code_failovers SET outage_notified_at = now() - interval '7 hours' WHERE outage_notified_at IS NOT NULL`);
  assert.equal((await run()).length, 0); await state(d, "healthy", 0); await run(); await state(d, "down", 6); assert.equal((await run()).length, 1); // recuperou e passou de 6 h
});
test("código com reserva só avisa se todos caírem; conta sem o recurso ou bloqueada não recebe", async () => {
  const p = await account("b@alerta.test"), d1 = await dns(p, "Um"), d2 = await dns(p, "Dois"); await code(p, d1, [d1, d2]); for (let i = 0; i < 8; i++) await dns(p, `Bom ${i}`);
  await state(d1, "down", 30); assert.equal((await run()).length, 0);
  await state(d2, "down", 12); const [m] = await run(); assert.equal(m.subject, "DNS fora do ar há 12 minutos: Dois e Um");
  for (const [email, alerts, st] of [["c@alerta.test", false, "active"], ["d@alerta.test", true, "suspended"]]) { const x = await account(email, alerts, st), y = await dns(x, "X"); await code(x, y); await state(y, "down", 20); }
  assert.equal((await run()).length, 0);
});
test("duas contas com o mesmo e-mail: um e-mail só; no máximo um por hora; falha no envio tenta de novo", async () => {
  const [p1, p2] = [await account("e@alerta.test"), await account("E@alerta.test")], d1 = await dns(p1, "Um"), d2 = await dns(p2, "Dois"), d3 = await dns(p1, "Tres"); await code(p1, d1); await code(p2, d2); await code(p1, d3);
  await state(d1, "down", 20); await state(d2, "down", 20);
  await alertOutages({ send: async () => { throw new Error("SMTP fora"); } });
  const got = await run(); assert.equal(got.length, 1); assert.equal(got[0].subject, "2 DNS fora do ar"); assert.match(got[0].text, /Conta:/);
  await state(d3, "down", 20); assert.equal((await run()).length, 0); // menos de 1 h do último
  const later = Date.now() + 61 * 60_000; await sql(`UPDATE provider_health SET last_checked_at = now() + interval '61 minutes' WHERE provider_id = :d3`, { d3 }); assert.equal((await run({ now: later })).length, 1);
});
test("muitos DNS caindo juntos: segura o e-mail", async () => {
  const p = await account("f@alerta.test"); const all = (await sql(`SELECT provider_id AS id FROM provider_health`)).map((r) => r.id); const d = await dns(p, "Meu"); await code(p, d);
  for (const id of [...all, d]) await state(id, "down", 6);
  assert.equal((await run()).length, 0); for (const id of all) await state(id, "healthy", 0); assert.equal((await run()).length, 1);
});
