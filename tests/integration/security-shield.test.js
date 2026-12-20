// Escudo: ataques simulados de IPs públicos (X-Forwarded-For atrás de proxy local) são bloqueados;
// aparelhos nunca; o Superadmin desbloqueia, libera e liga/desliga.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
process.env.RATE_LIMIT_DISABLED = "true";
process.env.TRUST_PROXY = "loopback";
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword } = await import("../../src/shared/crypto.js");
const { reloadShield } = await import("../../src/modules/security/shield.js");

const suffix = randomUUID().slice(0, 8);
const password = "Only-for-local-tests-2026!";
const ADMIN_IP = "198.51.100.10";
let server, base, root, token;

async function call(path, { ip, method = "GET", body, auth } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", "X-Forwarded-For": ip, ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* html/vazio */ }
  return { status: res.status, data };
}
const adminCall = (path, opts = {}) => call("/api/v1/admin/security" + path, { ip: ADMIN_IP, auth: token, ...opts });

before(async () => {
  await sequelize.query("DELETE FROM security_blocks; DELETE FROM security_allowlist; DELETE FROM security_settings WHERE key='trusted_ips'; UPDATE security_settings SET value='true' WHERE key='auto_block'");
  root = await db.AdminUser.create({ name: "Root", email: `root-shield-${suffix}@example.test`, passwordHash: await hashPassword(password), role: "superadmin" });
  server = createApp().listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  await reloadShield();
  const login = await call("/api/v1/auth/login", { ip: ADMIN_IP, method: "POST", body: { email: root.email, password, audience: "admin" } });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  token = login.data.accessToken;
  assert.equal((await adminCall("/")).status, 200);
});
after(async () => {
  server?.close();
  await root?.destroy();
  await sequelize.query("DELETE FROM security_blocks; DELETE FROM security_allowlist; DELETE FROM security_settings WHERE key='trusted_ips'");
  await sequelize.close();
});

test("varredura (.env, wp-login, phpmyadmin) bloqueia o IP, mas as rotas das TVs continuam liberadas", async () => {
  const ip = "203.0.113.50";
  for (const p of ["/.env", "/wp-login.php", "/phpmyadmin/", "/.git/config", "/cgi-bin/x", "/admin.php"]) await call(p, { ip });
  await new Promise((r) => setTimeout(r, 150));
  const blocked = await call("/api/v1/auth/login", { ip, method: "POST", body: { email: "x@y.z", password: "x" } });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.code, "IP_BLOCKED");
  // Aparelhos atrás do mesmo IP (CGNAT) não são afetados.
  for (const p of ["/api/v1/client/config", "/player_api.php", "/api/v1/msx/start.json", "/health"]) {
    const r = await call(p, { ip });
    assert.notEqual(r.data?.code, "IP_BLOCKED", p);
  }
  const panel = await adminCall("/");
  const row = panel.data.active.find((b) => b.ip === ip);
  assert.ok(row, "bloqueio aparece no painel");
  assert.equal(row.reason, "scan");
  // Desbloqueio pelo Superadmin: volta a responder na hora.
  assert.equal((await adminCall(`/blocks/${row.id}/unblock`, { method: "POST", body: {} })).status, 200);
  const after = await call("/api/v1/auth/login", { ip, method: "POST", body: { email: "x@y.z", password: "x" } });
  assert.notEqual(after.data?.code, "IP_BLOCKED");
});

test("força bruta no login: 20 senhas erradas bloqueiam; legítimo com 3 erros não", async () => {
  const ok = "203.0.113.60";
  for (let i = 0; i < 3; i++) await call("/api/v1/auth/login", { ip: ok, method: "POST", body: { email: root.email, password: "errada", audience: "admin" } });
  const good = await call("/api/v1/auth/login", { ip: ok, method: "POST", body: { email: root.email, password, audience: "admin" } });
  assert.equal(good.status, 200);

  const bad = "203.0.113.61";
  let last;
  for (let i = 0; i < 22; i++) last = await call("/api/v1/auth/login", { ip: bad, method: "POST", body: { email: `v${i}@x.test`, password: "123456", audience: "admin" } });
  await new Promise((r) => setTimeout(r, 150));
  last = await call("/api/v1/auth/login", { ip: bad, method: "POST", body: { email: root.email, password, audience: "admin" } });
  assert.equal(last.data?.code, "IP_BLOCKED");
});

test("IP do Superadmin e lista de confiança nunca são bloqueados; bloqueio manual e desbloquear tudo", async () => {
  for (const p of ["/.env", "/wp-login.php", "/phpmyadmin/", "/.git/config", "/cgi-bin/x", "/x.php", "/y.php"]) await call(p, { ip: ADMIN_IP });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal((await adminCall("/")).status, 200, "o próprio Superadmin não se bloqueia");

  const own = await adminCall("/blocks", { method: "POST", body: { ip: ADMIN_IP, hours: 1 } });
  assert.equal(own.status, 400);
  assert.equal(own.data.code, "OWN_IP");

  const manual = await adminCall("/blocks", { method: "POST", body: { ip: "192.0.2.0/24", hours: 0, note: "teste" } });
  assert.equal(manual.status, 201);
  assert.equal((await call("/api/v1/auth/login", { ip: "192.0.2.77", method: "POST", body: {} })).data?.code, "IP_BLOCKED");

  const allow = await adminCall("/allowlist", { method: "POST", body: { cidr: "192.0.2.77", note: "escritório" } });
  assert.equal(allow.status, 201);
  assert.notEqual((await call("/api/v1/auth/login", { ip: "192.0.2.77", method: "POST", body: {} })).data?.code, "IP_BLOCKED");
  assert.equal((await call("/api/v1/auth/login", { ip: "192.0.2.78", method: "POST", body: {} })).data?.code, "IP_BLOCKED");

  const all = await adminCall("/unblock-all", { method: "POST", body: {} });
  assert.equal(all.status, 200);
  assert.notEqual((await call("/api/v1/auth/login", { ip: "192.0.2.78", method: "POST", body: {} })).data?.code, "IP_BLOCKED");
});

test("bloqueio automático desligado: só observa e mostra no painel", async () => {
  assert.equal((await adminCall("/settings", { method: "PUT", body: { autoBlock: false } })).status, 200);
  const ip = "203.0.113.70";
  for (const p of ["/.env", "/wp-login.php", "/phpmyadmin/", "/.git/config", "/cgi-bin/x", "/z.php", "/w.php"]) await call(p, { ip });
  await new Promise((r) => setTimeout(r, 150));
  assert.notEqual((await call("/api/v1/auth/login", { ip, method: "POST", body: {} })).data?.code, "IP_BLOCKED");
  const panel = await adminCall("/");
  const s = panel.data.suspects.find((x) => x.ip === ip);
  assert.ok(s?.wouldBlock, "aparece como 'seria bloqueado'");
  await adminCall("/settings", { method: "PUT", body: { autoBlock: true } });
});

test("não-superadmin não acessa a tela de segurança", async () => {
  const r = await call("/api/v1/admin/security", { ip: ADMIN_IP });
  assert.equal(r.status, 401);
});
