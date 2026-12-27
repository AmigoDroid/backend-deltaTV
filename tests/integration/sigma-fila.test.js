// Sigma residencial: só renova quem pagou. Do Pix confirmado até a linha renovada, com o executor simulado por HTTP.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.ALLOW_PRIVATE_SOURCES = "true";
let paidRef = null; // Mercado Pago falso
const mp = http.createServer((req, res) => { let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(req.method === "GET" ? { id: 1, status: paidRef ? "approved" : "pending", payment_method_id: "pix", transaction_amount: 9999, external_reference: paidRef } : { id: Date.now(), date_of_expiration: JSON.parse(raw || "{}").date_of_expiration, point_of_interaction: { transaction_data: { qr_code: "PIX" } } })); }); });
await new Promise((ok) => mp.listen(0, "127.0.0.1", ok)); process.env.MP_API_BASE = `http://127.0.0.1:${mp.address().port}`;
const { createApp } = await import("../../src/app.js"); const db = await import("../../src/db/models/index.js"); const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword, encryptSecret } = await import("../../src/shared/crypto.js"); const { setBeta } = await import("../../src/modules/features/features.service.js"); const { sweepLost } = await import("../../src/modules/revenda-pro/integracao-sigma.service.js");
const sql = async (t, r = {}) => (await sequelize.query(t, { replacements: r }))[0]; const sfx = randomUUID().slice(0, 8); const password = "Only-for-local-tests-2026!";
const T = "/revenda-pro/panels/integracao-sigma"; let server; let base; let token; let partnerId; let providerId; let clientId; let painel; let wt;
const call = async (path, method = "GET", body, tk = token) => { const r = await fetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(tk ? { Authorization: `Bearer ${tk}` } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const sinal = async () => (await call(`${T}/worker/sinal`, "POST", { estado: "online" }, wt)).body.tarefa;
const licenca = async (t, item) => (await call(`${T}/worker/tarefa/${t.id}/comecar`, "POST", { item }, wt)).body.ok;
const fim = (t, itens, estado = "concluido", motivo) => call(`${T}/worker/tarefa/${t.id}/resultado`, "POST", { estado, ...(itens ? { report: { sync: { itens } } } : {}), ...(motivo ? { motivo } : {}) }, wt);
const cobrar = async () => { const c = await call(`/revenda-pro/clients/${clientId}/app-charge`, "POST", { option: 0 }); assert.equal(c.status, 201, JSON.stringify(c.body)); return c.body.id; };
const conferir = (id) => call(`/revenda-pro/clients/${clientId}/app-charge/${id}`);
const pagar = async () => { const id = await cobrar(); paidRef = id; const s = await conferir(id); paidRef = null; assert.equal(s.body.status, "paid"); return id; };
const linha = async (id) => (await sql(`SELECT line_status AS s, line_error AS e FROM whatsapp_renewals WHERE id=:id`, { id }))[0];
const fila = () => sql(`SELECT username, status, attempts, reason FROM sigma_renewals WHERE partner_id=:partnerId ORDER BY created_at`, { partnerId });
const avisos = async () => (await sql(`SELECT title FROM panel_alerts WHERE partner_id=:partnerId ORDER BY created_at`, { partnerId })).map((x) => x.title);
const ligar = (on = true, id = providerId) => call(`${T}/paineis/${painel.id}/dns`, "PUT", { providerId: id, on });
const ate = Math.floor(Date.now() / 1000) + 40 * 86400;

before(async () => {
  [{ id: partnerId }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, app_renew_enabled, revenda_house) VALUES ('R', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid', true, true) RETURNING id`, { s: `sf-${sfx}` });
  await db.AdminUser.create({ name: "Dono", email: `sf-${sfx}@example.test`, passwordHash: await hashPassword(password), role: "partner", partnerId });
  await sql(`INSERT INTO whatsapp_bots (partner_id, instance_name, webhook_secret, mp_token_enc) VALUES (:p, :i, 'x', :t)`, { p: partnerId, i: `sf-${sfx}`, t: encryptSecret("T") });
  providerId = (await db.PartnerProvider.create({ partnerId, name: "DNS 1", baseUrl: "http://127.0.0.1:9", playlistTemplate: "{base}/get.php?username={username}&password={password}", status: "active" })).id;
  const d = randomUUID(); const m = `BC:${sfx.slice(0, 2)}:${sfx.slice(2, 4)}:${sfx.slice(4, 6)}:${sfx.slice(6, 8)}:01`.toUpperCase();
  await sql(`INSERT INTO devices (id, mac, created_at, updated_at) VALUES (:d, :m, now(), now())`, { d, m });
  await sql(`INSERT INTO activations (device_id, mac, partner_id, provider_id, credentials_enc) VALUES (:d, :m, :p, :v, :c)`, { d, m, p: partnerId, v: providerId, c: encryptSecret(JSON.stringify({ username: "ana1", password: "s-ana1" })) });
  [{ id: clientId }] = await sql(`INSERT INTO reseller_clients (partner_id, mac, device_id, name, price_cents, due_date) VALUES (:p, :m, :d, 'Ana', 3500, current_date + 5) RETURNING id`, { p: partnerId, m, d });
  server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`;
  token = (await call("/auth/login", "POST", { email: `sf-${sfx}@example.test`, password, audience: "partner" }, null)).body.accessToken; await setBeta(partnerId, true, { type: "system" });
});
after(async () => { server?.close(); server?.closeAllConnections(); mp.close(); await sequelize.close(); });
beforeEach(async () => {
  for (const t of ["sigma_renewals", "sigma_tasks", "sigma_panels", "sigma_workers", "whatsapp_renewals", "panel_alerts"]) await sql(`DELETE FROM ${t} WHERE partner_id=:partnerId`, { partnerId });
  painel = (await call(`${T}/paineis`, "POST", { name: "Meu Sigma", url: "https://sigma.example.test", username: "rev", password: "senha-x", autoRenovar: true })).body; assert.equal((await ligar()).status, 200);
  wt = (await call(`${T}/worker/parear`, "POST", { code: (await call(`${T}/executores/codigo`, "POST", {})).body.code, computer: "PC" }, "")).body.token;
});

test("cobrança aberta e não paga: o executor não recebe nada", async () => {
  const id = await cobrar(); await conferir(id); assert.equal(await sinal(), null); assert.deepEqual(await fila(), []);
});

test("Pix pago: entra na fila, o executor recebe só quem pagou e a linha fica renovada", async () => {
  const id = await pagar(); assert.equal((await linha(id)).s, "queued"); assert.match((await conferir(id)).body.message, /Na fila do Sigma/);
  const t = await sinal(); assert.equal(t.kind, "renovar"); assert.equal(t.itens.length, 1); assert.equal(t.itens[0].username, "ana1"); assert.equal(t.itens[0].months, 1); assert.equal(t.itens[0].conferirAntes, false);
  assert.equal(await licenca(t, t.itens[0].id), true); assert.equal(await licenca(t, t.itens[0].id), false, "a licença vale uma vez");
  await fim(t, [{ id: t.itens[0].id, r: "renovado", until: ate }]); assert.deepEqual(await linha(id), { s: "renewed", e: null });
  assert.equal(await sinal(), null, "não repete"); assert.deepEqual(await avisos(), ["Renovação paga: na fila do Sigma", "Renovação paga pelo WhatsApp"]);
  const o = (await call(T)).body; assert.equal(o.renovacoes[0].status, "renovado"); assert.deepEqual(o.panels[0].dns.map((x) => x.id), [providerId]);
});

test("com a opção desligada espera a revenda tocar em Renovar pagos agora", async () => {
  await call(`${T}/paineis/${painel.id}`, "PATCH", { autoRenovar: false }); const id = await pagar(); assert.match((await linha(id)).e, /Renovar pagos agora/); assert.equal(await sinal(), null);
  assert.equal((await call(`${T}/paineis/${painel.id}/abrir`, "POST", {})).body.tarefa.kind, "renovar"); assert.equal((await sinal()).itens.length, 1);
});

test("PC desligado: o pagamento espera e sai quando ele volta", async () => {
  await sql(`UPDATE sigma_workers SET last_seen_at=now()-interval '1 hour' WHERE partner_id=:partnerId`, { partnerId }); const id = await pagar(); assert.match((await linha(id)).e, /Revenda Pro aberto/); assert.equal((await sinal()).itens.length, 1);
});

test("login falhou: volta para a fila com espera e, na terceira, chama a revenda", async () => {
  const id = await pagar();
  for (let n = 1; n <= 3; n += 1) { await sql(`UPDATE sigma_renewals SET next_at=now() WHERE partner_id=:partnerId`, { partnerId }); const t = await sinal(); assert.equal(t.itens.length, 1, `tentativa ${n}`); await fim(t, null, "falha_autenticacao", "Senha recusada."); if (n < 3) { assert.equal(await sinal(), null, "espera antes de repetir"); assert.equal((await linha(id)).s, "queued"); } }
  assert.equal((await linha(id)).s, "failed"); assert.match((await linha(id)).e, /Tentei 3 vezes. Senha recusada/); assert.equal((await avisos()).at(-1), "Renovação paga — renove a linha no painel");
});

test("PC caiu depois da licença: vira conferir e não se repete; a resposta atrasada ainda vale", async () => {
  const id = await pagar(); const t = await sinal(); await licenca(t, t.itens[0].id);
  await sql(`UPDATE sigma_workers SET last_seen_at=now()-interval '2 minutes' WHERE partner_id=:partnerId`, { partnerId }); await sweepLost();
  assert.equal((await fila())[0].status, "conferir"); assert.equal((await linha(id)).s, "manual"); assert.equal(await sinal(), null);
  await fim(t, [{ id: t.itens[0].id, r: "renovado", until: ate }]); assert.equal((await linha(id)).s, "renewed");
});

test("executor reiniciou no meio: não recebe de novo a tarefa que já tinha começado", async () => {
  await pagar(); const t = await sinal(); await licenca(t, t.itens[0].id); assert.equal(await sinal(), null); assert.equal((await fila())[0].status, "conferir");
});

test("executor reiniciou antes de começar: recebe a mesma tarefa", async () => { await pagar(); const t = await sinal(); const u = await sinal(); assert.equal(u.id, t.id); assert.equal(u.itens.length, 1); });

test("tentar de novo confere a data antes de gastar crédito", async () => {
  const id = await pagar(); const t = await sinal(); await licenca(t, t.itens[0].id); await fim(t, [{ id: t.itens[0].id, r: "conferir", motivo: "Não confirmou." }]); assert.equal((await linha(id)).s, "manual");
  const { retryPanelLine } = await import("../../src/modules/whatsapp/renew.service.js"); assert.equal((await retryPanelLine(id)).status, "queued"); const u = await sinal(); assert.equal(u.itens[0].conferirAntes, true);
});

test("a revenda renovou à mão: sai da fila e a licença é negada", async () => {
  const id = await pagar(); const t = await sinal(); const { markLineDone } = await import("../../src/modules/whatsapp/renew.service.js"); await markLineDone(partnerId, id, { type: "system" });
  assert.equal(await licenca(t, t.itens[0].id), false); await fim(t, []); assert.equal((await linha(id)).s, "renewed"); assert.equal(await sinal(), null);
});

test("resposta sem licença não conta como renovada", async () => { const id = await pagar(); const t = await sinal(); await fim(t, [{ id: t.itens[0].id, r: "renovado", until: ate }]); assert.notEqual((await linha(id)).s, "renewed"); });

test("executor antigo que não conhece renovar: avisa a revenda", async () => { const id = await pagar(); const t = await sinal(); await fim(t, null, "cancelado", "Atualize o programa."); assert.equal((await linha(id)).s, "failed"); });

const semPc = () => sql(`UPDATE sigma_workers SET last_seen_at=now()-interval '1 hour' WHERE partner_id=:partnerId`, { partnerId });
const pegar = async (auto) => (await call(`${T}/paineis/${painel.id}/fila/pegar`, "POST", { auto })).body.item;
const fechar = (item, body) => call(`${T}/fila/${item.id}/resultado`, "POST", { vez: item.vez, ...body });

test("sem PC executor: a página pega só quem pagou, uma vez, e a linha fica renovada", async () => {
  await semPc(); assert.equal(await pegar(false), null, "ninguém pagou"); const id = await pagar(); const item = await pegar(true);
  assert.equal(item.username, "ana1"); assert.equal(item.months, 1); assert.equal(await pegar(false), null, "outra aba não pega o mesmo"); assert.equal(await sinal(), null, "nem o executor");
  assert.equal((await fechar(item, { r: "renovado", until: ate })).status, 200); assert.deepEqual(await linha(id), { s: "renewed", e: null }); assert.equal((await fechar(item, { r: "falhou", motivo: "x" })).body.ignored, true);
});

test("página sozinha não renova com a opção desligada nem com o PC ligado; o clique renova", async () => {
  await pagar(); await sinal().then(() => sql(`UPDATE sigma_renewals SET status='fila', task_id=NULL, attempts=0 WHERE partner_id=:partnerId`, { partnerId })); assert.equal(await pegar(true), null, "PC ligado cuida");
  await semPc(); await call(`${T}/paineis/${painel.id}`, "PATCH", { autoRenovar: false }); assert.equal(await pegar(true), null); assert.ok(await pegar(false));
});

test("página fechada no meio vira conferir; adiado volta para a fila e desiste na terceira", async () => {
  await semPc(); const id = await pagar(); const item = await pegar(false); await sql(`UPDATE sigma_renewals SET updated_at=now()-interval '6 minutes' WHERE id=:id`, { id: item.id }); await sweepLost();
  assert.equal((await linha(id)).s, "manual"); assert.equal(await pegar(false), null); await fechar(item, { r: "renovado", until: ate }); assert.equal((await linha(id)).s, "renewed", "resposta atrasada vale");
  const b = await pagar(); for (let n = 1; n <= 3; n += 1) { const x = await pegar(false); assert.equal(x.vez, n); await fechar(x, { r: "adiado", motivo: "Sessão venceu." }); if (n < 3) assert.equal(await pegar(true), null, "espera"); } assert.equal((await linha(b)).s, "failed");
});

test("TVs do painel Sigma: usuário e ficha de cada uma, só dos DNS ligados", async () => {
  const r = await call(`${T}/paineis/${painel.id}/tvs`); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.tvs.length, 1); assert.equal(r.body.tvs[0].username, "ana1"); assert.equal(r.body.tvs[0].name, "Ana"); assert.ok(!JSON.stringify(r.body).includes("s-ana1"), "sem a senha");
  await ligar(false); assert.deepEqual((await call(`${T}/paineis/${painel.id}/tvs`)).body.tvs, []); assert.equal((await call(`${T}/paineis/${randomUUID()}/tvs`)).status, 404);
});

test("liberar o Sigma novo: aparece para quem não é beta; a chave antiga já liberada também vale", async () => {
  const { featuresOf, setFeature } = await import("../../src/modules/features/features.service.js"); const actor = { type: "system" }; const has = async () => (await featuresOf(partnerId)).features.includes("integracao-sigma");
  const salvar = (features) => sql(`UPDATE platform_settings SET value=jsonb_set(value::jsonb, '{features}', CAST(:f AS jsonb)) WHERE key='revenda_beta'`, { f: JSON.stringify(features) });
  await setBeta(partnerId, false, actor);
  try {
    await setFeature("integracao-sigma", { state: "beta" }, actor); assert.equal(await has(), false); assert.equal((await call(T)).status, 403);
    await setFeature("integracao-sigma", { state: "all" }, actor); assert.equal(await has(), true); assert.equal((await call(T)).status, 200); assert.equal((await call("/revenda-pro/panels/navegador")).status, 200);
    await salvar({ "sigma-navegador": { state: "all" }, "integracao-sigma": { state: "beta" } }); await setBeta(partnerId, false, actor); assert.equal(await has(), true, "liberou pela chave antiga");
    await setFeature("integracao-sigma", { state: "beta" }, actor); assert.equal(await has(), false, "voltar para beta vale mesmo com a antiga liberada");
  } finally { await salvar({}); await setBeta(partnerId, true, actor); }
});

test("acesso do painel só para a própria conta", async () => {
  assert.deepEqual((await call(`${T}/paineis/${painel.id}/acesso`, "POST", {})).body, { url: "https://sigma.example.test", username: "rev", password: "senha-x" }); assert.equal((await call(`${T}/paineis/${randomUUID()}/acesso`, "POST", {})).status, 404); assert.equal((await call(`${T}/paineis/${painel.id}/acesso`, "POST", {}, "")).status, 401);
});

test("servidor caiu ao fechar a tarefa: o item não fica preso", async () => {
  const id = await pagar(); const t = await sinal(); await licenca(t, t.itens[0].id); await sql(`UPDATE sigma_tasks SET estado='concluido', finished_at=now()-interval '5 minutes' WHERE id=:id`, { id: t.id });
  await sweepLost(); assert.equal((await fila())[0].status, "conferir"); assert.equal((await linha(id)).s, "manual");
});

test("DNS sem painel Sigma segue como antes; painel com pagos na fila não pode ser removido", async () => {
  await ligar(false); const a = await pagar(); assert.equal((await linha(a)).s, "manual"); assert.deepEqual(await fila(), []);
  await ligar(true); await pagar(); assert.equal((await call(`${T}/paineis/${painel.id}`, "DELETE")).body.code, "SIGMA_PANEL_FILA");
  assert.equal((await ligar(true, randomUUID())).status, 404);
});

/* ---------- não renovar duas vezes quem a revenda já renovou no Sigma ---------- */
const DIA = 86400; const agora = () => Math.floor(Date.now() / 1000);
const pega = async () => (await call(`${T}/paineis/${painel.id}/fila/pegar`, "POST", { auto: false })).body.item;
const responde = (i, body) => call(`${T}/fila/${i.id}/resultado`, "POST", { vez: i.vez, ...body });
const decidir = (id, acao, tk) => call(`${T}/fila/${id}/decidir`, "POST", { acao, confirm: true }, tk);
const comVencimento = async (until, fn) => { // servidor IPTV que informa o vencimento da linha
  const s = http.createServer((q, r) => { r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify({ user_info: { auth: 1, exp_date: String(until), status: "Active" } })); }); await new Promise((ok) => s.listen(0, "127.0.0.1", ok));
  const url = (u) => sql(`UPDATE partner_providers SET base_url=:u WHERE id=:providerId`, { u, providerId });
  await url(`http://127.0.0.1:${s.address().port}`); try { return await fn(); } finally { await url("http://127.0.0.1:9"); s.close(); s.closeAllConnections(); }
};

test("o vencimento da hora do pagamento vai junto para quem renova; sem resposta vai vazio", async () => {
  const antes = agora() + 3 * DIA; await comVencimento(antes, pagar); let i = await pega(); assert.equal(i.baseAte, antes); assert.equal(i.forcar, false); assert.equal(i.incerto, false); assert.ok(Math.abs(i.pagoEm - agora()) < 60);
  await sql(`DELETE FROM sigma_renewals WHERE partner_id=:partnerId`, { partnerId }); await pagar(); i = await pega(); assert.equal(i.baseAte, null);
});

test("o PC executor também recebe o vencimento da hora do pagamento", async () => {
  const antes = agora() + 3 * DIA; await comVencimento(antes, pagar); assert.equal((await sinal()).itens[0].baseAte, antes);
});

test("já renovado à mão: fecha como renovada e guarda o aviso de que não gastou crédito", async () => {
  const id = await pagar(); const i = await pega(); await responde(i, { r: "renovado", until: ate, motivo: "Já tinha sido renovado no Sigma." });
  assert.deepEqual(await linha(id), { s: "renewed", e: null }); assert.match((await fila())[0].reason, /Já tinha sido renovado/);
});

test("dois pagamentos do mesmo cliente: a renovação do primeiro não conta como feita à mão para o segundo", async () => {
  const antes = agora() + 3 * DIA; await comVencimento(antes, async () => { await pagar(); await pagar(); });
  const a = await pega(); assert.equal(a.baseAte, antes); await responde(a, { r: "renovado", until: antes + 30 * DIA });
  const b = await pega(); assert.notEqual(b.id, a.id); assert.equal(b.baseAte, antes + 30 * DIA); assert.equal(b.incerto, false);
});

test("dois pagamentos e um marcado como feito à mão: o outro vai como incerto", async () => {
  const um = await pagar(); await pagar(); const a = await pega(); await responde(a, { r: "conferir", motivo: "Dúvida." }); await decidir(a.id, "feito"); assert.ok(um);
  assert.equal((await pega()).incerto, true);
});

test("na dúvida a revenda decide: já está renovado fecha; renovar mesmo assim volta com a ordem de renovar", async () => {
  let id = await pagar(); let i = await pega(); assert.equal((await decidir(i.id, "feito")).status, 409, "em andamento não se decide");
  await responde(i, { r: "conferir", motivo: "Parece já renovado." }); assert.equal((await linha(id)).s, "manual");
  assert.equal((await decidir(i.id, "feito", "")).status, 401); assert.equal((await decidir(i.id, "feito")).status, 200); assert.deepEqual(await linha(id), { s: "renewed", e: null });
  assert.equal(await pega(), null); assert.equal((await decidir(i.id, "renovar")).status, 409, "já resolvida");
  await sql(`DELETE FROM sigma_renewals WHERE partner_id=:partnerId`, { partnerId });
  id = await pagar(); i = await pega(); await responde(i, { r: "conferir", motivo: "Parece já renovado." }); assert.equal((await decidir(i.id, "renovar")).status, 200); assert.equal((await linha(id)).s, "queued");
  const j = await pega(); assert.equal(j.id, i.id); assert.equal(j.forcar, true); await responde(j, { r: "renovado", until: ate }); assert.deepEqual(await linha(id), { s: "renewed", e: null });
});
