// Aviso de vencimento do painel: hoje, amanhã e em N dias, pelo calendário de Brasília.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
const { Partner } = await import("../../src/db/models/index.js"); const { sequelize } = await import("../../src/db/sequelize.js");
const { ensureExpiryAlerts } = await import("../../src/modules/notifications/alerts.service.js");
after(() => sequelize.close());
test("vence hoje, amanhã, em 3 dias e longe, a qualquer hora do dia", async () => {
  const end = new Date("2027-03-10T23:30:00-03:00");
  for (const [now, title] of [["2027-03-10T00:05:00-03:00", "O seu painel vence hoje"], ["2027-03-10T23:00:00-03:00", "O seu painel vence hoje"], ["2027-03-09T23:50:00-03:00", "O seu painel vence amanhã"],
    ["2027-03-09T00:05:00-03:00", "O seu painel vence amanhã"], ["2027-03-07T08:00:00-03:00", "O seu painel vence em 3 dias"], ["2027-03-06T23:50:00-03:00", undefined]]) {
    const p = await Partner.create({ name: "Conta", slug: `ea-${randomUUID().slice(0, 8)}`, kind: "reseller", distributionRole: "master", status: "active", startsAt: new Date("2027-01-01"), endsAt: end, panelPlan: "paid", panelGraceDays: 0 });
    await ensureExpiryAlerts(p, new Date(now)); await ensureExpiryAlerts(p, new Date(now));
    const [rows] = await sequelize.query("SELECT title FROM panel_alerts WHERE partner_id = :id", { replacements: { id: p.id } });
    assert.deepEqual(rows.map((r) => r.title), title ? [title] : [], now);
  }
});
