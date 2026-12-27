// Integração Sigma residencial: protocolo do worker, fila, estados, entrega da credencial cifrada e isolamento entre contas.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.ALLOW_PRIVATE_SOURCES = "true";
const { createApp } = await import("../../src/app.js"); const db = await import("../../src/db/models/index.js"); const { sequelize } = await import("../../src/db/sequelize.js"); const { hashPassword } = await import("../../src/shared/crypto.js"); const { setBeta } = await import("../../src/modules/features/features.service.js");

const sql = async (t, r = {}) => (await sequelize.query(t, { replacements: r }))[0]; const password = "Only-for-local-tests-2026!";
const WAT = "/revenda-pro/panels/integracao-sigma/worker"; const TAT = "/revenda-pro/panels/integracao-sigma"; const SIGMA_PASS = "senha-do-sigma-xyz";
let server; let base; let token; let token2; let partnerId; let partner2;
const call = async (path, method = "GET", body, auth = token) => { const r = await fetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };

async function contaBeta(prefixo) {
  const mail = `${prefixo}-${randomUUID().slice(0, 8)}@example.test`;
  const [{ id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, revenda_house) VALUES ('N', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid', true) RETURNING id`, { s: mail.split("@")[0] });
  await db.AdminUser.create({ name: "Ana Admin", email: mail, passwordHash: await hashPassword(password), role: "partner", partnerId: id });
  const tk = (await call("/auth/login", "POST", { email: mail, password, audience: "partner" }, "")).body.accessToken;
  await setBeta(id, true, { type: "system" });
  return { id, token: tk };
}
const novoPainel = (over = {}, auth = token) => call(`${TAT}/paineis`, "POST", { name: "Meu Sigma", url: "https://sigma.example.test", username: "rev", password: SIGMA_PASS, ...over }, auth);
async function parear(auth = token) { const code = (await call(`${TAT}/executores/codigo`, "POST", {}, auth)).body.code; return (await call(`${WAT}/parear`, "POST", { code, computer: "PC-casa" }, "")).body.token; }
const sinal = (wt, estado = "online") => call(`${WAT}/sinal`, "POST", { estado }, wt);
const validar = (panelId, id = randomUUID(), auth = token) => call(`${TAT}/paineis/${panelId}/validar`, "POST", { id }, auth);
const resultado = (wt, id, body) => call(`${WAT}/tarefa/${id}/resultado`, "POST", body, wt);

before(async () => {
  server = createApp().listen(0, "127.0.0.1"); await new Promise((ok) => server.once("listening", ok)); base = `http://127.0.0.1:${server.address().port}`;
  ({ id: partnerId, token } = await contaBeta("integ")); ({ id: partner2, token: token2 } = await contaBeta("integ2"));
});
after(async () => { server?.close(); server?.closeAllConnections(); await sequelize.close(); });
beforeEach(async () => { for (const p of [partnerId, partner2]) { await sql(`DELETE FROM sigma_tasks WHERE partner_id=:p`, { p }); await sql(`DELETE FROM sigma_panels WHERE partner_id=:p`, { p }); await sql(`DELETE FROM sigma_workers WHERE partner_id=:p`, { p }); } });

test("fluxo completo: cadastra painel, pareia, valida login e recebe a credencial decifrada; senha cifrada e fora da auditoria", async () => {
  const { status, body: painel } = await novoPainel(); assert.equal(status, 201);
  assert.ok(!JSON.stringify(painel).includes(SIGMA_PASS), "a resposta do cadastro não traz a senha");
  assert.equal(painel.host, "sigma.example.test"); assert.equal(painel.username, "rev");
  const enc = (await sql(`SELECT enc FROM sigma_panels WHERE id=:id`, { id: painel.id }))[0].enc;
  assert.ok(!enc.includes(SIGMA_PASS), "a senha está cifrada no banco");

  const wt = await parear();
  const { status: st, body: tarefa } = await validar(painel.id); assert.equal(st, 202); assert.equal(tarefa.estado, "aguardando");

  const entregue = (await sinal(wt)).body.tarefa;
  assert.deepEqual(entregue, { id: tarefa.id, kind: "validar_login", origin: "https://sigma.example.test", username: "rev", password: SIGMA_PASS });
  assert.equal((await call(`${TAT}/tarefas/${tarefa.id}`)).body.estado, "em_execucao");

  assert.equal((await resultado(wt, tarefa.id, { estado: "autenticacao_concluida", report: { login: 200, me: 200, cap: { approved: 1 } } })).status, 200);
  const fim = (await call(`${TAT}/tarefas/${tarefa.id}`)).body;
  assert.equal(fim.estado, "autenticacao_concluida"); assert.equal(fim.by, "Ana Admin");

  const logs = await sql(`SELECT action, metadata::text AS m FROM audit_logs WHERE entity_id IN (:pid, :tid)`, { pid: painel.id, tid: tarefa.id });
  assert.ok(!logs.map((l) => l.m).join(" ").includes(SIGMA_PASS), "a senha nunca aparece na auditoria");
  assert.ok(logs.some((l) => l.action === "sigma_panel.create" && l.m.includes("sigma.example.test")));
});

test("resultado de login errado vira falha_autenticacao e guarda o report", async () => {
  const { body: p } = await novoPainel(); const wt = await parear(); const { body: t } = await validar(p.id); await sinal(wt);
  await resultado(wt, t.id, { estado: "falha_autenticacao", report: { login: 401 }, motivo: "O Sigma não aceitou o usuário e a senha." });
  const fim = (await call(`${TAT}/tarefas/${t.id}`)).body;
  assert.equal(fim.estado, "falha_autenticacao"); assert.match(fim.motivo, /não aceitou/); assert.equal(fim.report.login, 401);
});

test("isolamento: outra conta não vê a tarefa nem o painel, e o worker dela não pega a tarefa", async () => {
  const { body: p } = await novoPainel(); const wt = await parear(); const { body: t } = await validar(p.id);
  assert.equal((await call(`${TAT}/tarefas/${t.id}`, "GET", null, token2)).status, 404);
  assert.equal((await validar(p.id, randomUUID(), token2)).status, 404);
  assert.equal((await call(`${TAT}/paineis/${p.id}`, "DELETE", null, token2)).status, 404);
  const wt2 = await parear(token2);
  assert.equal((await sinal(wt2)).body.tarefa, null, "o worker da outra conta não recebe a tarefa");
  assert.deepEqual((await sinal(wt)).body.tarefa.id, t.id, "o worker certo recebe");
});

test("idempotência e ocupado: mesmo id repete a tarefa; outro id com worker ocupado dá SIGMA_BUSY", async () => {
  const { body: p } = await novoPainel(); const wt = await parear(); const id = randomUUID();
  assert.equal((await validar(p.id, id)).body.id, id);
  assert.equal((await validar(p.id, id)).body.id, id, "mesmo id, mesma tarefa");
  assert.equal((await validar(p.id, randomUUID())).body.code, "SIGMA_BUSY");
  await sinal(wt); await resultado(wt, id, { estado: "autenticacao_concluida" });
  assert.equal((await validar(p.id, randomUUID())).status, 202, "com o worker livre, uma nova tarefa entra");
});

test("sem executor ligado não dá para validar", async () => {
  const { body: p } = await novoPainel();
  assert.equal((await validar(p.id)).body.code, "SIGMA_WORKER_OFFLINE");
});

test("tarefa abandonada pelo worker vira erro_comunicacao", async () => {
  const { body: p } = await novoPainel(); const wt = await parear(); const { body: t } = await validar(p.id);
  await sql(`UPDATE sigma_tasks SET created_at=now()-interval '3 minutes' WHERE id=:id`, { id: t.id });
  assert.equal((await call(`${TAT}/tarefas/${t.id}`)).body.estado, "erro_comunicacao");
});

test("resultado exige estado final e recusa estado fora da lista", async () => {
  const { body: p } = await novoPainel(); const wt = await parear(); const { body: t } = await validar(p.id); await sinal(wt);
  assert.equal((await resultado(wt, t.id, { estado: "em_execucao" })).status, 400);
  assert.equal((await resultado(wt, t.id, { estado: "voando" })).status, 400);
  assert.equal((await resultado(wt, t.id, { estado: "bloqueado", motivo: "CAP recusou" })).status, 200);
});

test("desligar revoga o worker: a chave dele para de valer", async () => {
  const wt = await parear();
  assert.equal((await sinal(wt)).status, 200);
  assert.equal((await call(`${TAT}/executores`, "DELETE")).status, 200);
  assert.equal((await sinal(wt)).body.code, "SIGMA_WORKER_OFF");
});

const abrir = (id) => call(`${TAT}/paineis/${id}/abrir`, "POST", {});

test("abrir com worker online e sem pagos só sincroniza: nunca manda renovar vencidos", async () => {
  const { body: p } = await novoPainel({ autoRenovar: true, cap: 10 }); assert.equal(p.autoRenovar, true); assert.equal(p.cap, 10);
  const wt = await parear(); const ab = await abrir(p.id); assert.equal(ab.body.modo, "worker"); assert.equal(ab.body.tarefa.kind, "sincronizar");
  const t = (await sinal(wt)).body.tarefa; assert.deepEqual(Object.keys(t).sort(), ["id", "kind", "origin", "password", "username"], "não vai autoRenovar: um executor antigo não renova ninguém");
});

test("sinal 'ocupado' mantém o executor vivo e não entrega tarefa", async () => {
  const { body: p } = await novoPainel(); const wt = await parear(); const { body: t } = await validar(p.id); await sinal(wt);
  await sql(`UPDATE sigma_workers SET last_seen_at=now()-interval '90 seconds' WHERE partner_id=:partnerId`, { partnerId });
  assert.equal((await sinal(wt, "ocupado")).body.tarefa, null); assert.equal((await call(`${TAT}/tarefas/${t.id}`)).body.estado, "em_execucao");
});

test("abrir com worker desligado devolve modo navegador com o acesso", async () => {
  const { body: p } = await novoPainel({ autoRenovar: true }); const ab = await abrir(p.id);
  assert.equal(ab.body.modo, "navegador"); assert.deepEqual(ab.body.acesso, { url: "https://sigma.example.test", username: "rev", password: SIGMA_PASS }); assert.equal(ab.body.naFila, 0);
});

test("painel inativo não abre", async () => {
  const { body: p } = await novoPainel({ status: "inativo" });
  assert.equal((await abrir(p.id)).body.code, "SIGMA_PANEL_INATIVO");
});

test("editar liga o auto-renovar e muda o teto", async () => {
  const { body: p } = await novoPainel();
  assert.equal(p.autoRenovar, false);
  const { body: up } = await call(`${TAT}/paineis/${p.id}`, "PATCH", { autoRenovar: true, cap: 25 });
  assert.equal(up.autoRenovar, true); assert.equal(up.cap, 25);
});
