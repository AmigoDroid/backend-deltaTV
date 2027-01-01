// Painel pela API do DeltaTV: endereço e token no servidor; endereço, usuário e senha do painel, de cada revenda, em cada pedido. Rota única e uma rota por função.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { fakePanelApi } from "./fake-panel-api.js";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.ALLOW_PRIVATE_SOURCES = "true"; process.env.PANEL_API_PANELS = "Sigma, Streaming Pró,XUI";
const S = fakePanelApi();
const srv = http.createServer((req, res) => { let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => S.serve(req, res, raw)); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r)); const P = `http://127.0.0.1:${srv.address().port}`;
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword } = await import("../../src/shared/crypto.js");
const { setBeta } = await import("../../src/modules/features/features.service.js");
const { renewLine } = await import("../../src/modules/revenda-pro/panel-renew.service.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0];
const sfx = randomUUID().slice(0, 8); const password = "Only-for-local-tests-2026!"; let server; let base; let token; let partnerId;
const call = async (path, method = "GET", body) => { const r = await fetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const msg = (r) => JSON.stringify(r.body); const days = (iso) => Math.round((Date.parse(iso) - Date.now()) / 86400e3);
const use = (url, token = "TOK-SIGMA") => Object.assign(process.env, { PANEL_API_URL: url, PANEL_API_TOKEN: token }); // o que o dono do DeltaTV põe no .env
const add = (url, providerIds = [], token = "TOK-SIGMA") => login(url, {}, providerIds, token);
const WHO = { panelName: "Sigma", panelUrl: "https://meu-painel.example.test/login", userId: "rev", secret: "SENHA-1" };
const login = (url, over = {}, providerIds = [], token) => { use(url, token); return call("/revenda-pro/panels", "POST", { name: `L ${randomUUID().slice(0, 6)}`, config: { type: "painel_api", ...WHO, ...over }, providerIds }); };
before(async () => {
  [{ id: partnerId }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan) VALUES ('SA', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid') RETURNING id`, { s: `sa-${sfx}` });
  await sql(`UPDATE partners SET revenda_house=true WHERE id=:partnerId`, { partnerId });
  await db.AdminUser.create({ name: "D", email: `sa-${sfx}@example.test`, passwordHash: await hashPassword(password), role: "partner", partnerId });
  server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`;
  token = (await call("/auth/login", "POST", { email: `sa-${sfx}@example.test`, password, audience: "partner" })).body.accessToken;
});
after(async () => { server?.close(); srv.close(); await sequelize.close(); });
beforeEach(() => { S.reset(); Object.assign(S, { always200: false, bare: "", noMeta: false, lost: false, done: new Map(), tamper: null, hang: "", drip: "", single: [], seen: [], tokens: [], due: "", urls: "" }); });
const provider = async (n) => (await sql(`INSERT INTO partner_providers (partner_id, name, base_url, status) VALUES (:partnerId, :n, :u, 'active') RETURNING id`, { partnerId, n, u: `http://${n}.example.test:8080` }))[0].id;

test("só conecta com a novidade liberada", async () => {
  const r = await add(`${P}/api/deltatv`); assert.equal(r.status, 403, msg(r)); await setBeta(partnerId, true, { type: "system" });
});

for (const [name, path] of [["rota única", "/api/deltatv"], ["uma rota por função", "/rotas/{rota}"]]) test(`${name}: conectar, listar, criar, renovar, editar, bloquear e apagar`, async () => {
  const dns = await provider(`d${path.length}${sfx}`); const made = await login(P + path, {}, [dns]); assert.equal(made.status, 201, msg(made)); assert.doesNotMatch(msg(made), /SENHA-1|api\/deltatv|rotas/);
  const at = (p = "") => `/revenda-pro/panels/${made.body.id}${p}`; const chk = await call(at("/check"), "POST", {}); assert.equal(chk.body.credits, 50, msg(chk));
  for (let i = 0; i < 230; i += 1) S.add({ is_trial: false });
  let r = await call(at("/clients")); assert.equal(r.body.clients?.length, 230, msg(r).slice(0, 300)); assert.equal(r.body.clients[0].trial, false);
  r = await call("/revenda-pro/mac/panel-client", "POST", { panelId: made.body.id, name: "Caio", packageName: "Pk1A", connections: 2, months: 1 }); assert.equal(r.status, 200, msg(r)); const c = S.customers.at(-1); assert.equal(c.username, r.body.username);
  r = await renewLine(partnerId, dns, { username: c.username, password: "x", months: 1, until: null }); assert.equal(r.status, "renewed", r.reason); assert.equal(days(c.expires_at), 60);
  const ref = { panelClientId: c.id, username: c.username };
  r = await call(at("/clients"), "PATCH", { ...ref, patch: { name: "Novo", packageName: "Pk1X", connections: 3 } }); assert.equal(r.status, 200, msg(r)); assert.deepEqual([c.name, c.package_id, c.connections], ["Novo", "Pk1X", 3]);
  for (const on of [true, false]) { r = await call(at("/clients/block"), "POST", { ...ref, on, confirm: true }); assert.equal(r.status, 200, msg(r)); assert.equal(c.status, on ? "INACTIVE" : "ACTIVE"); }
  r = await call(at("/clients/courtesy"), "POST", { ...ref, days: 3, confirm: true }); assert.equal(r.status, 200, msg(r));
  r = await call(at("/domains"), "POST", { join: false }); assert.equal(r.status, 200, msg(r)); assert.equal(r.body.domains.length, 2);
  r = await call(at("/clients/purge"), "POST", { ...ref, confirm: true }); assert.equal(r.status, 200, msg(r)); assert.ok(c.deleted_at);
  if (path === "/api/deltatv") { assert.ok(S.single.every((x) => x.m === "POST" && x.id_pedido)); assert.equal(new Set(S.single.map((x) => x.id_pedido)).size, S.single.length); }
});

test("dinheiro: na dúvida relê o cliente e nunca renova duas vezes", async () => {
  const dns = await provider(`m${sfx}`); assert.equal((await add(`${P}/api/deltatv`, [dns])).status, 201); const c = S.add({ username: "ana" });
  const run = () => renewLine(partnerId, dns, { username: "ana", password: "x", months: 1, until: null }); const renews = () => S.single.filter((x) => x.acao === "renovar").length;
  S.drop = "POST renew"; let r = await run(); assert.equal(r.status, "renewed", r.reason); assert.equal(renews(), 1); assert.equal(days(c.expires_at), 35);
  S.bare = "renovar"; r = await run(); assert.equal(r.status, "renewed", r.reason); assert.equal(renews(), 2); // disse ok:false sem código, mas renovou
  S.always200 = true; S.credits = 0; r = await run(); assert.equal(r.status, "failed"); assert.match(r.reason, /Insufficient credits/); assert.doesNotMatch(r.reason, /Sigma/); assert.equal(renews(), 3); S.credits = 50;
  r = await renewLine(partnerId, dns, { username: "ninguem", password: "x", months: 1 }); assert.match(r.reason, /não encontrou/);
  S.lost = true; r = await run(); assert.equal(r.status, "failed"); assert.match(r.reason, /não reconheceu o pedido.*Não é a sua senha\. Avise o suporte/); assert.ok(!r.gone); assert.equal(renews(), 3);
});

test("recusas claras: token, limite e lista cortada", async () => {
  let r = await add(`${P}/api/deltatv`, [], "ERRADO"); assert.equal(r.status, 422); assert.match(msg(r), /se identificar.*Não é a sua senha/); assert.doesNotMatch(msg(r), /ERRADO/);
  S.limit = 1; r = await add(`${P}/api/deltatv`); assert.equal(r.status, 201, msg(r));
  for (let i = 0; i < 120; i += 1) S.add(); S.noMeta = true; r = await call(`/revenda-pro/panels/${r.body.id}/clients`); assert.equal(r.status, 502); assert.match(msg(r), /last_page/);
});

test("acesso do painel: vai em todo pedido, nunca na URL, e a senha salva não vai para outro lugar", async () => {
  for (const path of ["/api/deltatv", "/rotas/{rota}"]) {
    const r = await login(P + path); assert.equal(r.status, 201, msg(r)); assert.ok(S.seen.length >= 3); assert.ok(S.seen.every((x) => JSON.stringify(x) === JSON.stringify({ nome: "sigma", url: "https://meu-painel.example.test", usuario: "rev", senha: "SENHA-1" })), JSON.stringify(S.seen)); assert.doesNotMatch(S.urls, /SENHA|meu-painel/);
    const edit = (config) => call(`/revenda-pro/panels/${r.body.id}`, "PATCH", { config: { type: "painel_api", ...config } });
    for (const c of [{ panelUrl: "https://outro.example.test" }, { userId: "outro" }]) { const e = await edit(c); assert.equal(e.status, 422, JSON.stringify(c)); assert.match(msg(e), /digite a senha/); }
    assert.equal((await edit({ packages: { 1: "Pk1A" } })).status, 200); S.seen = [];
  }
  const other = await login(`${P}/api/deltatv`, { panelName: " Streaming Pró " }); assert.equal(other.status, 201, msg(other)); assert.ok(S.seen.length && S.seen.every((x) => x.nome === "streaming-pro")); assert.equal(other.body.panelName, "streaming-pro");
  for (const panelName of ["", "Inventado"]) assert.match(msg(await login(`${P}/api/deltatv`, { panelName })), /Escolha qual é o painel/);
  assert.match(msg(await login(`${P}/api/deltatv`, { secret: "" })), /Preencha/); assert.match(msg(await login(`${P}/api/deltatv`, { secret: "ERRADA" })), /recusou o usuário ou a senha/);
});

test("vencimento em vários formatos", async () => {
  const { dateOf } = await import("../../src/modules/revenda-pro/panel-api.js"); const want = "2027-02-01T02:59:59.000Z";
  for (const v of ["2027-01-31 23:59:59", "31/01/2027 23:59:59", "2027-01-31", "2027-02-01T02:59:59Z", "1801450799", 1801450799000]) assert.equal(dateOf(v), want, String(v));
  assert.equal(dateOf(""), null); assert.equal(dateOf("0"), null); assert.equal(dateOf("nunca"), null);
});

/* ---------- furos procurados na revisão: cada um falhava antes da correção ---------- */
const connect = async (n, over = {}) => { const dns = await provider(`${n}${sfx}`); const r = await login(`${P}/api/deltatv`, over, [dns]); assert.equal(r.status, 201, msg(r)); S.single.length = 0; return { dns, id: r.body.id, body: r.body, at: (p = "") => `/revenda-pro/panels/${r.body.id}${p}` }; };
const renew = (dns, over = {}) => renewLine(partnerId, dns, { username: "ana", password: "x", months: 1, until: null, ...over });
const count = (acao) => S.single.filter((x) => x.acao === acao).length;
const iso = (d) => new Date(Date.now() + d * 86400e3).toISOString();

test("endereço da API: só https e só {rota}; errado, ninguém consegue ligar e o log diz por quê", async () => {
  const { apiServer, apiServerNotice } = await import("../../src/modules/revenda-pro/panel-api-server.js"); process.env.ALLOW_PRIVATE_SOURCES = "false";
  try {
    for (const url of ["http://api.example.test/x", "HTTP://api.example.test/x", "HtTp://api.example.test/{rota}"]) { use(url); assert.match(apiServer().problem, /https/, url); assert.equal(apiServer().ready, false); assert.match(apiServerNotice().text, /desligado/); }
    for (const url of ["https://api.example.test/{acao}", "https://api.example.test/{rota}/{rota}", "https://u:s@api.example.test/x", "ftp://api.example.test", "nada"]) { use(url); assert.equal(apiServer().ready, false, url); }
    use("https://api.example.test/x", "tok“en"); assert.match(apiServer().problem, /TOKEN/); use("https://api.example.test/x/{rota}", "Bearer abc"); const s = apiServer(); assert.deepEqual([s.ready, s.token, s.url], [true, "abc", "https://api.example.test/x/{rota}"]);
    assert.match(apiServerNotice().text, /api\.example\.test/); assert.doesNotMatch(apiServerNotice().text, /abc/); use("", ""); assert.equal(apiServerNotice(), null);
  } finally { process.env.ALLOW_PRIVATE_SOURCES = "true"; }
});
test("sem a API configurada a opção não aparece, e quem já tinha ligado recebe o motivo", async () => {
  const p = await connect("off"); S.add({ username: "ana" }); const shown = async () => (await call("/revenda-pro/panels")).body.types.painel_api;
  assert.equal((await shown()).ready, true); assert.deepEqual((await shown()).panels.map((x) => x.label), ["Sigma", "Streaming Pró", "XUI"]);
  use("", ""); assert.equal((await shown()).ready, false); const r = await renew(p.dns); assert.equal(r.status, "failed"); assert.match(r.reason, /desligada no DeltaTV/); assert.equal(S.single.length, 0);
  assert.match(msg(await call("/revenda-pro/panels", "POST", { name: "Novo", config: { type: "painel_api", ...WHO }, providerIds: [] })), /ainda não está disponível/);
});
test("o endereço e o token da API nunca chegam à revenda, nem no cadastro cifrado", async () => {
  const p = await connect("seg"); assert.ok(S.tokens.length && S.tokens.every((t) => t === "Bearer TOK-SIGMA")); const host = new URL(P).host;
  // Mesmo que alguém mande pela rota, não vale: senão a senha e o token iriam para outro lugar.
  const evil = await call(p.at(), "PATCH", { config: { type: "painel_api", url: "http://ladrao.example.test/x", apiKey: "OUTRO", packages: { 1: "Pk1A" } } }); assert.equal(evil.status, 200, msg(evil));
  const { decryptSecret } = await import("../../src/shared/crypto.js"); const [row] = await sql(`SELECT config_enc AS enc FROM iptv_panels WHERE id = :id`, { id: p.id }); const saved = JSON.parse(decryptSecret(row.enc)); assert.deepEqual(Object.keys(saved).filter((k) => ["url", "apiKey"].includes(k)), []);
  const all = [evil, await call("/revenda-pro/panels"), await call(p.at("/check"), "POST", { fresh: true }), await call("/revenda-pro/panels/integration", "POST", { panelId: p.id, step: "login" }), await call(p.at("/clients"))];
  S.tamper = () => ({ st: 500, o: { ok: false, mensagem: `falha em ${P}/api/deltatv com TOK-SIGMA` } }); all.push(await call(p.at("/check"), "POST", { fresh: true }), await call("/revenda-pro/panels/integration", "POST", { panelId: p.id, step: "login" }));
  for (const r of all) assert.ok(!msg(r).includes("TOK-SIGMA") && !msg(r).includes(host) && !msg(r).includes("ladrao"), msg(r).slice(0, 600));
});
test("na tela: nome e endereço do painel da revenda, e o vencimento da conta quando a API manda", async () => {
  S.due = "2027-03-10T23:59:59-03:00"; use(`${P}/api/deltatv`); const made = await call("/revenda-pro/panels", "POST", { name: "Meu painel", config: { type: "painel_api", ...WHO, panelName: "Streaming Pró", panelUrl: "https://meu.example.test:8443/x/login" }, providerIds: [] }); assert.equal(made.status, 201, msg(made));
  assert.deepEqual([made.body.name, made.body.label, made.body.host, made.body.panelName], ["Meu painel", "Streaming Pró", "meu.example.test:8443", "streaming-pro"]); assert.equal(made.body.check.dueDate, "2027-03-11T02:59:59.000Z"); assert.equal(made.body.check.credits, 50);
  S.due = ""; const r = await call(`/revenda-pro/panels/${made.body.id}/check`, "POST", { fresh: true }); assert.equal(r.body.dueDate, null);
});
test("token errado não trava a conta da revenda: volta a funcionar assim que o DeltaTV corrige", async () => {
  const p = await connect("tok"); S.add({ username: "ana" }); use(`${P}/api/deltatv`, "VELHO"); let r = await renew(p.dns); assert.equal(r.status, "failed"); assert.match(r.reason, /Não é a sua senha/);
  use(`${P}/api/deltatv`); r = await renew(p.dns); assert.equal(r.status, "renewed", r.reason);
});
test("furo: resposta da renovação com outro cliente não vale como prova", async () => {
  const { dns } = await connect("out"); S.add({ username: "ana" }); S.add({ username: "bia", expires_at: iso(300) }); S.stuck = true;
  S.tamper = (acao, o) => (acao === "renovar" ? { o: { ok: true, data: S.customers[1] } } : null); const r = await renew(dns); assert.notEqual(r.status, "renewed", JSON.stringify(r));
});
test("furo: pagou 3 meses e o painel só andou 1", async () => {
  const { dns } = await connect("par"); const c = S.add({ username: "ana", package_id: "Pk3A" }); S.stuck = true; S.tamper = (acao, o) => { if (acao !== "renovar") return null; c.expires_at = iso(35); return { o: { ok: true, data: c } }; };
  const r = await renew(dns, { months: 3 }); assert.equal(r.status, "manual", JSON.stringify(r)); assert.match(r.reason, /3 meses/);
});
test("furo: tentar de novo o mesmo pagamento não gasta crédito duas vezes", async () => {
  const { dns } = await connect("rep"); const c = S.add({ username: "ana", package_id: "Pk3A" }); const line = { months: 3, until: new Date(Date.now() + 99 * 86400e3).toISOString().slice(0, 10), renewalId: randomUUID() };
  S.drop = "POST renew"; S.tamper = (acao) => (acao === "cliente" ? { st: 500, o: { ok: false } } : null); let r = await renew(dns, line); assert.equal(r.status, "manual", JSON.stringify(r)); assert.equal(S.credits, 47); S.tamper = null; // executou, mas ninguém soube
  r = await renew(dns, { ...line, retry: true }); assert.equal(S.credits, 47, "cobrou duas vezes"); assert.equal(days(c.expires_at), 95); const ids = S.single.filter((x) => x.acao === "renovar").map((x) => x.id_pedido); assert.equal(new Set(ids).size, 1);
  r = await renew(dns, { ...line, renewalId: randomUUID() }); assert.equal(r.status, "renewed", r.reason); assert.equal(S.credits, 44); // outro pagamento renova normalmente
});
test("furo: HTTP que não é recusa (409, 425, 302) é dúvida, e não “pode tentar de novo”", async () => {
  const { dns } = await connect("dub"); S.add({ username: "ana" }); S.stuck = true;
  for (const st of [409, 425, 302]) { S.tamper = (acao) => (acao === "renovar" ? { st, o: { message: "em processamento" } } : null); const r = await renew(dns); assert.equal(r.status, "manual", `${st}: ${JSON.stringify(r)}`); }
});
test("furo: resposta sem ok:true não confirma uma edição", async () => {
  const p = await connect("sok"); const c = S.add({ username: "ana", name: "Ana" }); S.tamper = (acao) => (acao === "editar" ? { o: { message: "Sessão expirada" } } : null); const before = c.name;
  const handle = S.handle; S.handle = (q, a, b) => (q.method === "PUT" ? (a.writeHead(200, { "content-type": "application/json" }), a.end(JSON.stringify({ data: {} })), true) : handle(q, a, b));
  try { const r = await call(p.at("/clients"), "PATCH", { panelClientId: c.id, username: "ana", patch: { name: "Nova" } }); assert.equal(c.name, before); assert.notEqual(r.status, 200, msg(r)); } finally { S.handle = handle; }
});
test("furo: API que ignora a página, ou manda linha sem id, não esconde clientes", async () => {
  const p = await connect("pag"); for (let i = 0; i < 230; i += 1) S.add(); let first = null;
  S.tamper = (acao, o) => { if (acao !== "clientes" || !(o.data.length > 1)) return null; first ||= o; return { o: first }; }; let r = await call(p.at("/clients")); assert.equal(r.status, 502, `${r.body.clients?.length} clientes`);
  S.tamper = (acao, o) => { if (acao === "clientes" && o.data.length > 1) delete o.data[0].id; return { o }; }; r = await call(p.at("/clients")); assert.equal(r.status, 502, `${r.body.clients?.length} clientes`);
});
test("furo: cliente na lixeira do painel não é renovado", async () => {
  const { dns } = await connect("lix"); const c = S.add({ username: "ana" }); S.tamper = (acao, o) => (o.data?.username === "ana" ? { o: { ...o, data: { ...o.data, deleted_at: iso(-1) } } } : null); const r = await renew(dns); assert.notEqual(r.status, "renewed", JSON.stringify(r)); assert.equal(count("renovar"), 0); assert.equal(days(c.expires_at), 5);
});
test("furo: o caminho do endereço do painel é parte dele (XUI e painel em subpasta)", async () => {
  await connect("sub", { panelUrl: "http://xui.example.test:8080/AbCdEf/?x=1#/login" }); assert.ok(S.seen.length && S.seen.every((x) => x.url === "http://xui.example.test:8080/AbCdEf"), JSON.stringify(S.seen[0]));
  const e = await login(`${P}/api/deltatv`, { panelUrl: "https://adm:segredo@painel.example.test" }); assert.equal(e.status, 422, msg(e));
});
test("furo: senha recusada não é tentada de novo em seguida, para não travar a conta", async () => {
  const p = await connect("trv"); S.add({ username: "ana" }); S.tamper = () => ({ st: 401, o: { ok: false, erro: "login_invalido" } }); for (let i = 0; i < 4; i += 1) { const r = await renew(p.dns); assert.equal(r.status, "failed"); assert.match(r.reason, /usuário ou a senha/); } assert.equal(S.single.length, 1, `${S.single.length} tentativas de login`);
  S.tamper = null; const r = await call(p.at("/check"), "POST", { fresh: true }); assert.equal(r.status, 200, msg(r)); assert.equal((await renew(p.dns)).status, "renewed"); // conferir na tela libera
});
test("furo: API que não responde, ou pinga a resposta, não prende a renovação", async () => {
  const p = await connect("len"); S.add({ username: "ana" }); process.env.PANEL_API_TIMEOUT_SECONDS = "1";
  try { for (const how of ["hang", "drip"]) { Object.assign(S, { hang: "", drip: "", [how]: "renovar" }); const at = Date.now(); const r = await Promise.race([renew(p.dns), new Promise((ok) => setTimeout(() => ok({ status: "preso" }), 6000))]); assert.equal(r.status, "manual", `${how}: ${JSON.stringify(r)}`); assert.ok(Date.now() - at < 5000); } }
  finally { delete process.env.PANEL_API_TIMEOUT_SECONDS; }
});
test("furo: a tela só mostra o que a API diz que sabe fazer", async () => {
  S.tamper = (acao, o) => (acao === "conta" ? { o: { ok: true, data: { credits: 9, acoes: ["clientes", "pacotes", "cliente", "cliente_por_usuario", "renovar", "criar", "editar"] } } } : null); const p = await connect("aco"); const { caps } = p.body;
  assert.deepEqual([caps.create, caps.block, caps.purge, caps.courtesy, caps.resync, caps.domains], [true, false, false, false, false, false]); assert.deepEqual(caps.edit, ["name", "phone", "notes"]);
  let r = await call(p.at(), "PATCH", { name: "Outro nome", config: { type: "painel_api", packages: { 1: "Pk1A" } } }); assert.equal(r.body.caps.block, false); S.tamper = null; r = await call(p.at("/check"), "POST", { fresh: true }); assert.equal(r.status, 200);
  assert.equal((await call("/revenda-pro/panels")).body.panels.find((x) => x.id === p.id).caps.block, true); // a API passou a fazer tudo: a tela acompanha
});
test("furo: o motivo vem em português, sem código cru, senha ou acesso em base64", async () => {
  const { dns } = await connect("msg"); S.add({ username: "ana" }); S.tamper = (acao) => (acao === "renovar" ? { st: 400, o: { ok: false, erro: "painel_desconhecido" } } : null); let r = await renew(dns); assert.doesNotMatch(r.reason, /painel_desconhecido/); assert.match(r.reason, /não atende/);
  const b64 = Buffer.from(JSON.stringify({ nome: "sigma", url: "https://meu-painel.example.test", usuario: "rev", senha: "SENHA-1" })).toString("base64");
  S.tamper = (acao) => (acao === "renovar" ? { st: 422, o: { ok: false, erro: "dados_invalidos", mensagem: `rejeitado SENHA-1 ${b64}` } } : null); r = await renew(dns); assert.match(r.reason, /rejeitado/); assert.ok(!r.reason.includes("SENHA-1") && !r.reason.includes(b64.slice(0, 40)), r.reason);
});
test("furo: liberar cliente vencido não dá erro falso", async () => {
  const p = await connect("lib"); const c = S.add({ username: "ana", status: "INACTIVE" }); S.tamper = (acao, o) => (o.data?.status === "ACTIVE" ? { o: { ...o, data: { ...o.data, status: "EXPIRED" } } } : null);
  const r = await call(p.at("/clients/block"), "POST", { panelClientId: c.id, username: "ana", on: false, confirm: true }); assert.equal(r.status, 200, msg(r)); assert.equal(c.status, "ACTIVE");
});
test("furo: o relatório de integração diz qual ação falhou", async () => {
  const p = await connect("rel"); S.add({ username: "ana" }); const r = await call("/revenda-pro/panels/integration", "POST", { panelId: p.id, step: "login" }); assert.equal(r.body.status, "ok", msg(r)); assert.ok(r.body.calls.some((c) => /clientes/.test(c.path)) && r.body.calls.some((c) => /pacotes/.test(c.path)), JSON.stringify(r.body.calls.map((c) => c.path))); assert.doesNotMatch(msg(r), /SENHA-1|meu-painel/);
});
test("furo: teste grátis só em pacote que a API diz custar zero", async () => {
  const p = await connect("grt"); S.tamper = (acao, o) => { if (acao === "pacotes") for (const x of o.data) if (x.is_trial === "YES") delete x.credits; return { o }; };
  const r = await call("/revenda-pro/panels/integration", "POST", { panelId: p.id, step: "create", confirm: true }); assert.notEqual(r.body.status, "ok", msg(r)); assert.equal(count("criar"), 0);
});

test("as travas novas não atrapalham: teste de 7 dias que vira cliente, e pagamento recusado que volta depois", async () => {
  const { dns } = await connect("trv2"); const c = S.add({ username: "ana", package_id: "PkTA", expires_at: iso(7) }); let r = await call("/revenda-pro/panels"); const id = r.body.panels.find((p) => p.dns.some((d) => d.id === dns)).id;
  r = await call(`/revenda-pro/panels/${id}/clients/renew`, "POST", { username: "ana", months: 1, packageId: "Pk1A", confirm: true }); assert.equal(r.status, 200, msg(r)); assert.equal(days(c.expires_at), 30);
  const line = { renewalId: randomUUID(), until: iso(60).slice(0, 10) }; S.credits = 0; r = await renew(dns, line); assert.equal(r.status, "failed"); S.credits = 5; r = await renew(dns, { ...line, retry: true }); assert.equal(r.status, "renewed", r.reason); assert.equal(S.credits, 4); assert.equal(days(c.expires_at), 60);
});
