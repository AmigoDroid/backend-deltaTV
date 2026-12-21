// Tela Início do admin: /admin/dashboard/insights responde com todas as partes e
// exige login com permissão de painel.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
process.env.RATE_LIMIT_DISABLED = "true";
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword } = await import("../../src/shared/crypto.js");
const { _parts } = await import("../../src/modules/dashboard/insights.service.js");

const suffix = randomUUID().slice(0, 8);
const password = "Only-for-local-tests-2026!";
let server, base, root, token;

before(async () => {
  root = await db.AdminUser.create({ name: "Root", email: `root-insights-${suffix}@example.test`, passwordHash: await hashPassword(password), role: "superadmin" });
  server = createApp().listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(base + "/api/v1/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: root.email, password, audience: "admin" }) });
  token = (await res.json()).accessToken;
});
after(async () => {
  await root?.destroy().catch(() => {});
  server?.close();
  await sequelize.close();
});

test("cada consulta da tela Início roda sem erro", async () => {
  for (const [name, fn] of Object.entries(_parts)) {
    await assert.doesNotReject(fn(), `parte ${name}`);
  }
});

test("GET /admin/dashboard/insights devolve as partes da tela", async () => {
  const res = await fetch(base + "/api/v1/admin/dashboard/insights", { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const d = await res.json();
  assert.equal(d.series30.length, 30);
  assert.equal(d.revenue.months.length, 12);
  assert.equal(d.expiring7.length, 7);
  for (const k of ["platforms", "dns", "topNetworks", "trials", "services", "feed"]) assert.ok(k in d, k);
  assert.equal(d.services.database.state, "ok");
});

test("sem login não abre", async () => {
  const res = await fetch(base + "/api/v1/admin/dashboard/insights");
  assert.equal(res.status, 401);
});
