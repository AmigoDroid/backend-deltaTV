// Renovar e criar teste pela tela do Sigma, com o Chrome de verdade e um painel simulado. O que importa: uma gravação só, no cliente certo, e sucesso só depois de conferir.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sigmaTela, SIGMA_TOKEN } from "../integration/fake-sigma-tela.js";
import { guard } from "../../src/modules/revenda-pro/sigma-local/mapa-tela.js";
import { openBrowser } from "../../src/modules/revenda-pro/sigma-local/navegador.js";
import { createTest, readClients, readTests, renewClient } from "../../src/modules/revenda-pro/sigma-local/operacoes.js";
const chrome = [process.env.SIGMA_TEST_CHROME, "/usr/bin/google-chrome", "/opt/google/chrome/chrome"].find((p) => p && existsSync(p)); const skip = chrome ? false : "sem Google Chrome";
const S = sigmaTela(); const gate = {}; const root = mkdtempSync(join(tmpdir(), "sigma-op-")); let P; let context; let page; let stopped;
const o = () => ({ origin: P, waits: [0, 300], answerMs: 4_000, quietMs: 800 }); const days = (sec) => Math.round((sec - Date.now() / 1000) / 86400);
before(async () => { await new Promise((ok) => S.server.listen(0, "127.0.0.1", ok)); P = `http://127.0.0.1:${S.server.address().port}`; if (skip) return;
  context = await openBrowser({ origin: P, profile: join(root, "p"), executablePath: chrome, headless: true, sandbox: false }); page = context.pages()[0]; stopped = await guard(context, gate);
  await page.goto(P); await page.evaluate((t) => { localStorage.t = t; }, SIGMA_TOKEN); });
after(async () => { await context?.close(); S.server.close(); S.server.closeAllConnections(); rmSync(root, { recursive: true, force: true }); });
beforeEach(() => S.reset());

test("renova o cliente certo, uma vez, e confirma pelo vencimento novo", { skip }, async () => {
  const r = await renewClient(page, gate, { ...o(), username: "ana01" }); assert.equal(r.ok, true, r.reason); assert.equal(r.renewed.username, "ana01"); assert.equal(days(r.renewed.until), 35);
  assert.deepEqual(S.writes, [{ m: "POST", p: "/api/customers/C0/renew", b: { package_id: "P1", connections: 1 } }]); assert.equal(gate.permit, null);
});
test("a tela que envia duas vezes só consegue uma", { skip }, async () => {
  S.mode = "envia-duas"; const r = await renewClient(page, gate, { ...o(), username: "ana01" }); assert.equal(r.ok, true, r.reason); assert.equal(S.writes.length, 1); assert.equal(days(r.renewed.until), 35);
});
test("pacote diferente do que o cliente tem: não envia", { skip }, async () => {
  S.mode = "outro-pacote"; const r = await renewClient(page, gate, { ...o(), username: "ana01" }); assert.equal(r.ok, false); assert.equal(r.unsure, undefined); assert.match(r.reason, /pacote na janela.*Nada foi alterado/); assert.equal(S.writes.length, 0);
});
test("recusa clara é falha; mentira e queda pedem conferência ou se confirmam sozinhas, sem repetir", { skip }, async () => {
  S.mode = "recusa"; let r = await renewClient(page, gate, { ...o(), username: "ana01" }); assert.equal(r.ok, false); assert.equal(r.unsure, undefined); assert.match(r.reason, /402.*Créditos insuficientes/);
  S.reset(); S.mode = "mente"; r = await renewClient(page, gate, { ...o(), username: "ana01" }); assert.equal(r.unsure, true); assert.match(r.reason, /vencimento no Sigma não mudou/); assert.equal(S.writes.length, 1);
  S.reset(); S.mode = "cai"; r = await renewClient(page, gate, { ...o(), username: "ana01" }); assert.equal(r.ok, true, r.reason); assert.equal(S.writes.length, 1);
});
test("sem crédito, teste ou usuário que não existe: para antes, sem gravar", { skip }, async () => {
  S.customers[0].is_trial = "YES"; let r = await renewClient(page, gate, { ...o(), username: "ana01" }); assert.match(r.reason, /ainda é um teste/); r = await renewClient(page, gate, { ...o(), username: "ana0" }); assert.match(r.reason, /Não achei o usuário/);
  S.mode = "sem-credito"; r = await renewClient(page, gate, { ...o(), username: "bia02" }); assert.match(r.reason, /não liberou o botão/); assert.equal(S.writes.length, 0);
});
test("mais de 20 clientes: lê todos e acha quem não está na primeira página", { skip }, async () => {
  S.reset(60); S.customers.push({ ...S.customers[0], id: "Z", username: "zeca99" }); let r = await readClients(page, o()); assert.equal(r.clients.length, 64); assert.equal(r.total, 64);
  r = await renewClient(page, gate, { ...o(), username: "zeca99" }); assert.equal(r.ok, true, r.reason); assert.deepEqual(S.writes.map((w) => w.p), ["/api/customers/Z/renew"]);
});
test("teste rápido: só os de nome único, cria um e devolve o acesso", { skip }, async () => {
  const list = await readTests(page, o()); assert.deepEqual(list.tests.map((t) => t.id), ["T1", "T2"]);
  let r = await createTest(page, gate, { ...o(), packageId: "T1" }); assert.equal(r.ok, true, r.reason); assert.equal(r.trial.password, "pw-teste"); assert.match(r.trial.username, /^teste/); assert.equal(S.writes.length, 1); assert.equal(S.writes[0].b.package_id, "T1");
  S.reset(); S.mode = "mente"; r = await createTest(page, gate, { ...o(), packageId: "T2" }); assert.equal(r.unsure, true); assert.equal(S.writes.length, 1); r = await createTest(page, gate, { ...o(), packageId: "P1" }); assert.match(r.reason, /Nada foi criado/);
});
test("ensaio: vai até o último botão nas duas operações e não grava nada", { skip }, async () => {
  let r = await renewClient(page, gate, { ...o(), username: "ana01", rehearse: true }); assert.deepEqual(r, { ok: true, rehearsed: true }); r = await createTest(page, gate, { ...o(), packageId: "T1", rehearse: true }); assert.deepEqual(r, { ok: true, rehearsed: true });
  S.mode = "outro-pacote"; r = await renewClient(page, gate, { ...o(), username: "ana01", rehearse: true }); assert.equal(r.ok, false); assert.equal(S.writes.length, 0); assert.equal(gate.permit, null);
});
test("fora de uma operação, nada grava; sessão vencida avisa", { skip }, async () => {
  stopped.length = 0; await page.goto(`${P}/#/customers`); await page.evaluate(() => fetch("/api/customers/C0/renew", { method: "POST", body: "{}" }).catch(() => {})); assert.equal(S.writes.length, 0); assert.equal(stopped.length, 1);
  S.session = false; const r = await renewClient(page, gate, { ...o(), username: "ana01" }); assert.equal(r.login, true); assert.equal(S.writes.length, 0);
});
