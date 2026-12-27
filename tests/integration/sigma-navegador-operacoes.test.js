// Regras do servidor para o que mexe no Sigma: confirmação, uma vez só, "não confirmado" e quem pediu. O programa local é simulado por HTTP.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.ALLOW_PRIVATE_SOURCES = "true";
const { createApp } = await import("../../src/app.js"); const db = await import("../../src/db/models/index.js"); const { sequelize } = await import("../../src/db/sequelize.js"); const { hashPassword, sha256 } = await import("../../src/shared/crypto.js"); const { setBeta } = await import("../../src/modules/features/features.service.js");
const sql = async (t, r = {}) => (await sequelize.query(t, { replacements: r }))[0]; const password = "Only-for-local-tests-2026!"; let server; let base; let token; let key; let partnerId; let browserId; const at = "/revenda-pro/panels/navegador";
const call = async (path, method = "GET", body, auth = token) => { const r = await fetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth}` }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const beat = async () => (await call(`${at}/programa/sinal`, "POST", { state: "conectado" }, key)).body.operation; const answer = (id, body) => call(`${at}/programa/operacoes/${id}`, "POST", body, key);
const renew = (more = {}) => call(`${at}/operacoes`, "POST", { id: randomUUID(), kind: "renovar", username: "ana01", confirm: true, ...more }); const get = async (id) => (await call(`${at}/operacoes/${id}`)).body;
before(async () => {
  await sql(`DELETE FROM platform_settings WHERE key='revenda_beta'`); const mail = `nav-op-${randomUUID().slice(0, 8)}@example.test`;
  [{ id: partnerId }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, revenda_house) VALUES ('N', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid', true) RETURNING id`, { s: mail.split("@")[0] });
  await db.AdminUser.create({ name: "Ana Admin", email: mail, passwordHash: await hashPassword(password), role: "partner", partnerId }); server = createApp().listen(0, "127.0.0.1"); await new Promise((ok) => server.once("listening", ok)); base = `http://127.0.0.1:${server.address().port}`;
  token = (await call("/auth/login", "POST", { email: mail, password, audience: "partner" }, "")).body.accessToken; await setBeta(partnerId, true, { type: "system" }); key = randomUUID();
  [{ id: browserId }] = await sql(`INSERT INTO sigma_browsers (partner_id, token_hash, origin, computer, state, paired_at, last_seen_at) VALUES (:p, :h, 'https://sigma.example.test', 'PC', 'conectado', now(), now()) RETURNING id`, { p: partnerId, h: sha256(key) });
});
after(async () => { await sql(`DELETE FROM platform_settings WHERE key='revenda_beta'`); server?.close(); server?.closeAllConnections(); await sequelize.close(); });
beforeEach(async () => { await sql(`DELETE FROM sigma_operations WHERE partner_id=:p`, { p: partnerId }); await beat(); });

test("renovar exige confirmação, registra quem pediu e só conclui com o vencimento conferido", async () => {
  assert.equal((await renew({ confirm: false })).status, 400); const { body: op } = await renew(); assert.equal(op.status, "queued"); assert.equal(op.target, "ana01");
  assert.deepEqual(await beat(), { id: op.id, kind: "renovar", params: { username: "ana01" } }); assert.equal(await beat(), null);
  await answer(op.id, { ok: true, renewed: { username: "ana01", before: 100, until: 200 } }); const done = await get(op.id); assert.equal(done.status, "done"); assert.equal(done.by, "Ana Admin"); assert.deepEqual(done.summary, { before: 100, until: 200 });
  const logs = await sql(`SELECT action, result, metadata FROM audit_logs WHERE entity_id=:id ORDER BY created_at`, { id: op.id }); assert.deepEqual(logs.map((l) => [l.action, l.result, l.metadata.target]), [["sigma_browser.renovar", "success", "ana01"], ["sigma_browser.renovar.result", "success", "ana01"]]);
});
test("não renova duas vezes: mesmo pedido, outro em andamento e logo depois de concluir", async () => {
  const id = randomUUID(); const [a, b] = await Promise.all([renew({ id }), renew({ id })]); assert.equal(a.body.id, id); assert.equal(b.body.id, id); assert.equal((await renew()).body.code, "SIGMA_BUSY"); assert.equal((await renew({ username: "bia02" })).body.code, "SIGMA_BUSY"); assert.equal((await renew({ id, username: "bia02" })).body.code, "SIGMA_BAD_ID");
  await beat(); await answer(id, { ok: true, renewed: { username: "ana01", before: 100, until: 200 } }); assert.equal((await renew({ id })).body.status, "done"); assert.equal((await renew()).body.code, "SIGMA_RENEW_AGAIN");
  assert.equal((await renew({ username: "bia02" })).status, 202); await beat(); await sql(`UPDATE sigma_operations SET status='failed' WHERE partner_id=:p AND status='running'`, { p: partnerId }); assert.equal((await renew({ again: true })).status, 202);
});
test("sem certeza nunca vira sucesso: cliente trocado, programa que some e resposta que chega depois", async () => {
  let { body: op } = await renew(); await beat(); await answer(op.id, { ok: true, renewed: { username: "outro", before: 1, until: 2 } }); assert.equal((await get(op.id)).status, "unsure"); assert.match((await renew()).body.message, /não foi confirmada/);
  ({ body: op } = await renew({ again: true })); await beat(); await sql(`UPDATE sigma_browsers SET last_seen_at=now()-interval '2 minutes' WHERE id=:id`, { id: browserId }); const lost = await get(op.id); assert.equal(lost.status, "unsure"); assert.match(lost.reason, /Confira no Sigma/);
  await answer(op.id, { ok: true, renewed: { username: "ana01", before: 100, until: 200 } }); assert.equal((await get(op.id)).status, "done"); await answer(op.id, { ok: false, reason: "atrasada" }); assert.equal((await get(op.id)).status, "done");
});
test("acesso salvo: cifrado no banco, só para o mesmo endereço e usuário, e sem senha na auditoria", async () => {
  const a = { origin: "https://sigma.example.test", username: "rev" }; await call(`${at}/operacoes`, "POST", { id: randomUUID(), kind: "clientes" }); const use = (b) => call(`${at}/acesso/usar`, "POST", b);
  assert.equal((await use(a)).status, 404); assert.equal((await call(`${at}/acesso`, "PUT", { ...a, password: "senha-do-sigma" })).status, 200);
  const o = await call(at); assert.equal(o.status, 200); assert.ok(o.body.operations.length > 0); assert.deepEqual(o.body.saved, a); assert.doesNotMatch(JSON.stringify(o.body), /senha-do-sigma/); assert.equal((await use(a)).body.password, "senha-do-sigma");
  assert.equal((await use({ ...a, origin: "https://outro.example.test" })).status, 404); assert.equal((await use({ ...a, username: "outro" })).status, 404); assert.equal((await call(`${at}/acesso`, "PUT", { ...a, origin: "https://x.test/caminho", password: "x" })).status, 400);
  assert.doesNotMatch(JSON.stringify([await sql(`SELECT * FROM sigma_accesses`), await sql(`SELECT * FROM audit_logs WHERE action LIKE 'sigma_access.%'`)]), /senha-do-sigma/); const uses = async () => (await sql(`SELECT 1 FROM audit_logs WHERE action='sigma_access.use'`)).length; const n = await uses(); await use(a); assert.equal(await uses(), n + 1);
  assert.equal((await call(`${at}/acesso`, "DELETE")).status, 200); assert.equal((await call(at)).body.saved, null); assert.equal((await use(a)).status, 404);
});
test("cadastro: criar, editar, bloquear e apagar exigem confirmação, guardam quem pediu e não deixam dados pessoais no pedido", async () => {
  const ask = (b) => call(`${at}/operacoes`, "POST", { id: randomUUID(), ...b }); const data = { name: "Maria Particular", phone: "85999990000", notes: "obs particular" }; const row = async (id) => (await sql(`SELECT * FROM sigma_operations WHERE id=:id`, { id }))[0];
  assert.equal((await ask({ kind: "criar", username: "maria01", packageId: "P1", data })).status, 400); assert.equal((await ask({ kind: "criar", username: "a b", packageId: "P1", data, confirm: true })).status, 400); assert.equal((await ask({ kind: "apagar", username: "ana01" })).status, 400);
  let { body: op } = await ask({ kind: "criar", username: "maria01", packageId: "P1", data, confirm: true }); assert.deepEqual((await beat()).params, { username: "maria01", packageId: "P1", ...data });
  await answer(op.id, { ok: true, created: { username: "maria01", password: "senha-nova", until: 500, package: "Mensal", server: "A", screens: 1 } }); assert.equal((await get(op.id)).result.created.password, "senha-nova"); assert.doesNotMatch(JSON.stringify([await row(op.id), await sql(`SELECT * FROM audit_logs WHERE entity_id=:id`, { id: op.id })]), /Particular|99990000|particular|senha-nova/);
  for (const [kind, d] of [["editar", { patch: { name: "Maria Particular" } }], ["bloquear", { on: true }], ["apagar", null]]) { ({ body: op } = await ask({ kind, username: "ana01", confirm: true, ...(d ? { data: d } : {}) })); assert.equal((await beat()).kind, kind); await answer(op.id, { ok: true, changed: { username: "ana01" } }); const r = await get(op.id); assert.equal(r.status, "done"); assert.equal(r.by, "Ana Admin"); assert.doesNotMatch(JSON.stringify(await row(op.id)), /Particular/); }
  ({ body: op } = await ask({ kind: "apagar", username: "ana01", confirm: true })); await beat(); await answer(op.id, { ok: true, changed: { username: "outro" } }); assert.equal((await get(op.id)).status, "unsure");
  assert.equal((await ask({ kind: "editar", username: "ana01", data: { patch: { password: "x" } }, confirm: true })).status, 400);
});
test("teste: lista, cria, e a senha não fica no banco nem na auditoria", async () => {
  const ask = (b) => call(`${at}/operacoes`, "POST", { id: randomUUID(), ...b }); let { body: op } = await ask({ kind: "testes" }); await beat(); await answer(op.id, { ok: true, tests: [{ id: "T1", name: "TESTE", server: "A" }] }); assert.equal((await get(op.id)).result.tests.length, 1);
  ({ body: op } = await ask({ kind: "teste", packageId: "T1", label: "TESTE", confirm: true })); assert.deepEqual((await beat()).params, { packageId: "T1" }); await answer(op.id, { ok: true, trial: { username: "t1", password: "segredo-do-teste", until: 300, package: "TESTE" } });
  const r = await get(op.id); assert.equal(r.result.trial.password, "segredo-do-teste"); assert.equal(r.summary.username, "t1"); const saved = JSON.stringify([await sql(`SELECT * FROM sigma_operations`), await sql(`SELECT * FROM audit_logs WHERE entity_id=:id`, { id: op.id })]); assert.doesNotMatch(saved, /segredo-do-teste/);
});
