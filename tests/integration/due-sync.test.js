// Vencimento da ficha x painel IPTV: comparar, avisar e sincronizar sem apagar mês pago nem provocar renovação em dobro.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.ALLOW_PRIVATE_SOURCES = "true";
const { createApp } = await import("../../src/app.js"); const db = await import("../../src/db/models/index.js"); const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword, encryptSecret } = await import("../../src/shared/crypto.js"); const { setBeta } = await import("../../src/modules/features/features.service.js"); const due = await import("../../src/modules/revenda-pro/due-sync.service.js");
const sql = async (t, r = {}) => (await sequelize.query(t, { replacements: r }))[0]; const password = "Only-for-local-tests-2026!";
const dia = (n) => new Date(Date.now() + n * 86_400_000).toLocaleDateString("en-CA", { timeZone: "America/Fortaleza" }); const seg = (ymd) => Math.floor(Date.parse(`${ymd}T23:00:00-03:00`) / 1000);
const linhas = new Map(); let fora = false; let hits = 0; let aoLer = null; // servidor da lista: usuário -> data, 'recusada' ou null (não vence)
const iptv = http.createServer(async (req, res) => { hits += 1; const u = new URL(req.url, "http://x").searchParams.get("username"); if (aoLer) await aoLer(u); if (fora) { res.writeHead(502); return res.end("nginx"); }
  const v = linhas.get(u); res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ user_info: v === "recusada" || v === undefined ? { auth: 0 } : { auth: 1, status: "Active", exp_date: v ? String(seg(v)) : null } })); });
await new Promise((ok) => iptv.listen(0, "127.0.0.1", ok));
let server; let base; let n = 0;
const conta = async (beta = true) => {
  const s = randomUUID().slice(0, 8); const [{ id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, revenda_house) VALUES ('R', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid', true) RETURNING id`, { s: `ds-${s}` });
  await db.AdminUser.create({ name: "Dono", email: `ds-${s}@example.test`, passwordHash: await hashPassword(password), role: "partner", partnerId: id }); if (beta) await setBeta(id, true, { type: "system" });
  const r = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: `ds-${s}@example.test`, password, audience: "partner" }) }); const token = (await r.json()).accessToken;
  const [{ id: painel }] = await sql(`INSERT INTO iptv_panels (partner_id, name, type, config_enc) VALUES (:id, 'Neey', 'neey', 'x') RETURNING id`, { id });
  const dns = (await db.PartnerProvider.create({ partnerId: id, name: "DNS", baseUrl: `http://127.0.0.1:${iptv.address().port}`, playlistTemplate: "{base}/get.php?username={username}&password={password}", status: "active" })).id; await sql(`UPDATE partner_providers SET panel_id=:painel WHERE id=:dns`, { painel, dns });
  return { id, dns, call: async (path, method = "GET", body) => { const x = await fetch(`${base}/api/v1/revenda-pro${path}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) }); return { status: x.status, body: await x.json().catch(() => null) }; } };
};
let c;
const tv = async (nome, user, vence, { dns = c.dns, grupo = null, teste = false } = {}) => { n += 1; const d = randomUUID(); const mac = `DE:${d.slice(0, 2)}:${d.slice(2, 4)}:${d.slice(4, 6)}:${d.slice(6, 8)}:${String(n % 100).padStart(2, "0")}`.toUpperCase();
  await sql(`INSERT INTO devices (id, mac, created_at, updated_at) VALUES (:d, :mac, now(), now())`, { d, mac }); await sql(`INSERT INTO activations (device_id, mac, partner_id, provider_id, credentials_enc) VALUES (:d, :mac, :p, :dns, :e)`, { d, mac, p: c.id, dns, e: encryptSecret(JSON.stringify({ username: user, password: "s" })) });
  return (await sql(`INSERT INTO reseller_clients (partner_id, mac, device_id, name, due_date, group_id, is_trial) VALUES (:p, :mac, :d, :nome, :vence, :grupo, :teste) RETURNING id`, { p: c.id, mac, d, nome, vence, grupo, teste }))[0].id; };
const ver = async () => (await c.call("/due-sync")).body; const tipos = async () => Object.fromEntries((await ver()).diferentes.map((x) => [x.name, x.preso ? `preso:${x.preso}` : x.tipo]));
const aplicar = async (itens, extra = {}) => (await c.call("/due-sync/apply", "POST", { itens, confirm: true, ...extra })).body;
const vence = async (id) => (await sql(`SELECT to_char(due_date,'YYYY-MM-DD') AS d FROM reseller_clients WHERE id=:id`, { id }))[0].d;
const sino = () => sql(`SELECT title, link, read_at FROM panel_alerts WHERE partner_id=:p AND kind='due-sync' ORDER BY created_at`, { p: c.id });
const pago = (cliente, extra) => sql(`INSERT INTO whatsapp_renewals (partner_id, client_id, months, amount_cents, status, webhook_secret, line_status, renewed_until, paid_at, expires_at) VALUES (:p, :cliente, 1, 3500, :status, 'x', :linha, :ate, :em, now() + interval '20 minutes') RETURNING id`, { p: c.id, cliente, status: "paid", linha: null, ate: null, em: new Date(), ...extra });
before(async () => { server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server?.close(); server?.closeAllConnections(); iptv.close(); iptv.closeAllConnections(); await sequelize.close(); });
beforeEach(async () => { linhas.clear(); fora = false; aoLer = null; hits = 0; c = await conta(); });

test("compara, avisa uma vez, sincroniza e o aviso sai do sino", async () => {
  const ana = await tv("Ana", "ana", dia(2)); await tv("Igual", "igual", dia(10)); linhas.set("ana", dia(32)).set("igual", dia(10));
  await due.checkNow(c.id); assert.deepEqual(await tipos(), { Ana: "acerta" }); const [s] = await sino(); assert.match(s.title, /1 cliente com vencimento diferente/); assert.equal(s.link, "#/vencimentos"); assert.equal(await vence(ana), dia(2), "não muda sozinho");
  await due.checkNow(c.id, { force: true }); assert.equal((await sino()).length, 1);
  const r = await aplicar([{ clientId: ana, de: dia(2), para: dia(32) }]); assert.equal(r.ok, 1, JSON.stringify(r)); assert.equal(await vence(ana), dia(32)); assert.deepEqual(await tipos(), {}); assert.ok((await sino())[0].read_at);
  assert.equal((await sql(`SELECT count(*)::int AS n FROM audit_logs WHERE action='client.due.sync' AND entity_id=:ana`, { ana }))[0].n, 1);
  assert.equal((await aplicar([{ clientId: ana, de: dia(32), para: dia(2) }], { lido: true })).ok, 1, "desfazer"); assert.equal(await vence(ana), dia(2));
});

test("quem pagou e ainda não foi renovado no painel não perde o mês pago", async () => {
  const ana = await tv("Ana", "ana", dia(32)); const bia = await tv("Bia", "bia", dia(32)); linhas.set("ana", dia(2)).set("bia", dia(2)); await pago(ana, { linha: "queued", ate: dia(32) }); await pago(bia, { linha: "manual", ate: dia(32) });
  await due.checkNow(c.id); assert.deepEqual(await tipos(), { Ana: "preso:fila", Bia: "preso:falta" }); assert.equal((await sino()).length, 0);
  for (const lido of [false, true]) { const r = await aplicar([{ clientId: ana, de: dia(32), para: dia(2) }, { clientId: bia, de: dia(32), para: dia(2) }], { lido }); assert.equal(r.ok, 0); assert.match(r.itens.map((x) => x.motivo).join(), /fila para renovar.*renove lá primeiro|renove lá primeiro.*fila para renovar/); }
  assert.equal(await vence(ana), dia(32)); assert.equal(await vence(bia), dia(32));
});

test("pagamento manual já resolvido no painel deixa de prender", async () => {
  const ana = await tv("Ana", "ana", dia(32)); linhas.set("ana", dia(60)); await pago(ana, { linha: "manual", ate: dia(32) }); await due.checkNow(c.id); assert.deepEqual(await tipos(), { Ana: "acerta" });
});

test("cobrança em aberto prende: sincronizar antes do Pix renovaria em dobro", async () => {
  const ana = await tv("Ana", "ana", dia(2)); linhas.set("ana", dia(32)); const [r] = await pago(ana, { status: "pending", em: null }); await due.checkNow(c.id); assert.deepEqual(await tipos(), { Ana: "preso:cobranca" });
  assert.equal((await aplicar([{ clientId: ana, de: dia(2), para: dia(32) }])).ok, 0); await sql(`UPDATE whatsapp_renewals SET expires_at=now()-interval '1 minute' WHERE id=:id`, r); assert.equal((await aplicar([{ clientId: ana, de: dia(2), para: dia(32) }])).ok, 1);
});

test("baixar bastante a data pede escolha; diferença de até 3 dias é acerto; 1 dia não toca o sino", async () => {
  await tv("PagouPorFora", "a", dia(40)); await tv("Drift", "b", dia(31)); linhas.set("a", dia(5)).set("b", dia(30)); await due.checkNow(c.id); assert.deepEqual(await tipos(), { PagouPorFora: "diminui", Drift: "acerta" }); assert.match((await sino())[0].title, /^1 cliente/);
});

test("leitura velha não acusa diferença: ficha mudada ou pagamento depois da leitura", async () => {
  const ana = await tv("Ana", "ana", dia(5)); linhas.set("ana", dia(5)); await due.checkNow(c.id);
  await c.call(`/clients/${ana}`, "PATCH", { dueDate: dia(35) }); linhas.set("ana", dia(35)); assert.deepEqual(await tipos(), {}); const antes = hits; await due.checkNow(c.id); assert.equal(hits, antes + 1, "relê só quem mudou"); assert.deepEqual(await tipos(), {});
  linhas.set("ana", dia(65)); await due.checkNow(c.id, { force: true }); assert.deepEqual(await tipos(), {}, "lido há menos de 2 minutos");
});

test("a data do painel ou a da ficha mudou com a tela aberta: não grava", async () => {
  const ana = await tv("Ana", "ana", dia(2)); linhas.set("ana", dia(32)); await due.checkNow(c.id); linhas.set("ana", dia(62));
  let r = await aplicar([{ clientId: ana, de: dia(2), para: dia(32) }]); assert.match(r.itens[0].motivo, /mudou/); assert.equal((await ver()).diferentes[0].para, dia(62));
  r = await aplicar([{ clientId: ana, de: dia(1), para: dia(62) }]); assert.equal(r.ok, 0); assert.equal(await vence(ana), dia(2));
  // o Pix cai enquanto o servidor responde
  aoLer = async () => { await sql(`UPDATE reseller_clients SET due_date=:d WHERE id=:ana`, { d: dia(33), ana }); }; r = await aplicar([{ clientId: ana, de: dia(2), para: dia(62) }]); assert.equal(r.ok, 0); assert.equal(await vence(ana), dia(33));
});

test("servidor fora, usuário recusado e linha sem vencimento não viram diferença", async () => {
  const ana = await tv("Ana", "ana", dia(9)); await tv("SemVenc", "livre", dia(9)); await tv("Longe", "longe", dia(9)); linhas.set("ana", "recusada").set("livre", null).set("longe", "2099-01-01"); await due.checkNow(c.id);
  let o = await ver(); assert.deepEqual(o.diferentes, []); assert.deepEqual(o.recusados.map((x) => x.name), ["Ana"]); assert.equal(o.semVenc, 2); assert.equal((await sino()).length, 0);
  fora = true; await sql(`UPDATE client_due_checks SET checked_at=now()-interval '1 day' WHERE partner_id=:p`, { p: c.id }); await due.checkNow(c.id); o = await ver(); assert.equal(o.fora, 3); assert.equal((await aplicar([{ clientId: ana, de: dia(9), para: dia(1) }])).itens[0].ok, false); assert.equal(await vence(ana), dia(9));
});

test("muitos usuários recusados não fazem o servidor parecer fora do ar", async () => {
  for (let i = 0; i < 8; i += 1) { await tv(`Xis ${i}`, `x${i}`, dia(9)); linhas.set(`x${i}`, "recusada"); } await tv("Zeca", "z", dia(2)); linhas.set("z", dia(32)); await due.checkNow(c.id); assert.deepEqual(await tipos(), { Zeca: "acerta" });
});

test("cliente com várias TVs: a mesma data vale uma vez para o grupo; datas diferentes pedem escolha", async () => {
  const a = await tv("Ana", "ana", dia(2)); await sql(`UPDATE reseller_clients SET group_id=id WHERE id=:a`, { a }); const b = await tv("Ana", "ana", dia(2), { grupo: a }); linhas.set("ana", dia(32)); await due.checkNow(c.id); assert.equal((await ver()).diferentes.length, 1);
  assert.equal((await aplicar([{ clientId: a, de: dia(2), para: dia(32) }, { clientId: b, de: dia(2), para: dia(32) }])).itens.length, 1); assert.equal(await vence(b), dia(32));
  await tv("Ana", "ana2", dia(32), { grupo: a }); linhas.set("ana2", dia(20)); await due.checkNow(c.id); const [d] = (await ver()).diferentes; assert.equal(d.tipo, "misto"); assert.deepEqual(d.datas, [dia(20), dia(32)]); assert.equal(d.para, dia(20));
});

test("teste grátis, DNS sem painel e ficha sem data", async () => {
  await tv("Teste", "t", dia(1), { teste: true }); const solto = (await db.PartnerProvider.create({ partnerId: c.id, name: "Solto", baseUrl: `http://localhost:${iptv.address().port}`, playlistTemplate: "{base}/get.php?username={username}&password={password}", status: "active" })).id;
  await tv("Solto", "s", dia(1), { dns: solto }); await tv("SemData", "sd", null); linhas.set("t", dia(30)).set("s", dia(30)).set("sd", dia(30)); await due.checkNow(c.id); assert.deepEqual(await tipos(), { SemData: "sem_data" }); assert.equal((await sino()).length, 0);
});

test("ignorar tira da lista e do sino, e dá para voltar atrás", async () => {
  const ana = await tv("Ana", "ana", dia(2)); linhas.set("ana", dia(32)); await due.checkNow(c.id); assert.equal((await c.call("/due-sync/ignore", "POST", { clientId: ana, on: true })).status, 200); assert.deepEqual(await tipos(), {}); assert.ok((await sino())[0].read_at); assert.equal((await ver()).ignorados.length, 1);
  await c.call("/due-sync/ignore", "POST", { clientId: ana, on: false }); assert.deepEqual(await tipos(), { Ana: "acerta" });
});

test("uma conta não vê nem muda cliente de outra; sem a novidade a tela fica fechada", async () => {
  const ana = await tv("Ana", "ana", dia(2)); linhas.set("ana", dia(32)); await due.checkNow(c.id); const dona = c; c = await conta(false);
  assert.equal((await c.call("/due-sync")).status, 403); for (const lido of [true, false]) assert.match((await aplicar([{ clientId: ana, de: dia(2), para: dia(32) }], { lido })).itens[0].motivo, /não encontrado/); assert.equal(await vence(ana), dia(2)); c = dona;
  assert.equal((await c.call("/due-sync/apply", "POST", { itens: [{ clientId: ana, de: dia(2), para: "2026-02-31" }], confirm: true })).status, 400);
});

test("rotina: só confere contas com a novidade e não repete quem foi lido há pouco", async () => {
  await tv("Ana", "ana", dia(2)); linhas.set("ana", dia(32)); const dona = c; c = await conta(false); await tv("Bia", "bia", dia(2)); linhas.set("bia", dia(32)); await due.runDueChecks();
  const lidos = (await sql(`SELECT partner_id AS p FROM client_due_checks WHERE partner_id IN (:ids)`, { ids: [dona.id, c.id] })).map((x) => x.p); assert.deepEqual(lidos, [dona.id]); const antes = hits; await due.runDueChecks(); assert.equal(hits, antes);
});
