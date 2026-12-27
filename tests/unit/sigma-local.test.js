// Sigma no navegador do administrador: diagnóstico, login feito pela pessoa, sessão guardada e mapa das telas sem gravar nada.
// Os testes com navegador precisam do Google Chrome (ou SIGMA_TEST_CHROME=/caminho) e são pulados sem ele.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockedAt, capAnswer, loginAnswer, NEXT_STEP } from "../../src/modules/revenda-pro/sigma-local/estado.js";
import { hideData, plainRoute, scrubMap } from "../../src/modules/revenda-pro/sigma-local/mapa-tela.js";
import { enter, openBrowser, originOf, profileOf } from "../../src/modules/revenda-pro/sigma-local/navegador.js";
import { run } from "../../src/modules/revenda-pro/sigma-local/index.js";

const chrome = [process.env.SIGMA_TEST_CHROME, "/usr/bin/google-chrome", "/opt/google/chrome/chrome"].find((p) => p && existsSync(p));
const skip = chrome ? false : "sem Google Chrome";
const PASS = "senha-muito-secreta"; const TOKEN = "eyJtoken-de-sessao-muito-secreto";

/* ---------- Sigma simulado: só o que o código do projeto já confirmou (sign-in, auth/login, auth/me) e uma tela qualquer para o mapa ---------- */
const S = { mode: "", posts: [], writes: 0 };
const APP = `<!doctype html><title>Painel</title><body><script>
const app = document.body, api = (m, p, b) => fetch(p, { method: m, headers: { "content-type": "application/json", authorization: "Bearer " + (localStorage.t || "") }, body: b && JSON.stringify(b) });
async function login(e) { e.preventDefault(); const f = e.target; let cap = "";
  if (window.CAP) { await api("POST", "/cap/challenge"); const r = await (await api("POST", "/cap/redeem", {})).json(); cap = r.token || ""; if (!cap) return; }
  const r = await api("POST", "/api/auth/login", { username: f.username.value, password: f.password.value, "cap-token": cap }); if (r.ok) { localStorage.t = (await r.json()).token; location.hash = "#/customers"; show(); } }
async function show() { const me = localStorage.t && (await api("GET", "/api/auth/me")).ok;
  if (!me) { location.hash = "#/sign-in"; app.innerHTML = '<form><input name="username"><input type="password" name="password"><button type="submit">Entrar</button></form>'; app.querySelector("form").onsubmit = login; return; }
  app.innerHTML = '<nav><a href="#/customers">Clientes</a></nav><main><h1>Clientes</h1><button id="new">Novo cliente</button><table><thead><tr><th>Usuário</th><th>Vencimento</th></tr></thead><tbody><tr><td>fulano.de.tal</td><td>01/02/2027</td><td><button aria-label="Renovar">x</button></td></tr></tbody></table></main>';
  document.getElementById("new").onclick = () => { const d = document.createElement("div"); d.setAttribute("role", "dialog"); d.innerHTML = '<h2>Renovar fulano.de.tal</h2><label for="n">Nome</label><input id="n" value="Maria da Silva"><button id="save">Salvar</button>'; app.append(d); d.querySelector("#save").onclick = () => api("POST", "/api/customers/aB3xY9kLm/renew", { package_id: "1" }).catch(() => {}); }; }
</script><script>window.CAP = __CAP__; show();</script>`;
const srv = http.createServer((req, res) => {
  let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
    const send = (st, o, h = {}) => { res.writeHead(st, { "content-type": typeof o === "string" ? "text/html; charset=utf-8" : "application/json", ...h }); res.end(typeof o === "string" ? o : JSON.stringify(o)); };
    if (req.method === "POST") S.posts.push(req.url);
    if (S.mode === "403") return send(403, "<h1>403</h1>");
    if (S.mode === "cf") return send(403, "<title>Just a moment...</title>", { "cf-mitigated": "challenge", server: "cloudflare" });
    if (req.url === "/cap/challenge") return send(200, { token: "d" });
    if (req.url === "/cap/redeem") return S.mode === "cap-bloqueia" ? send(403, { success: false, reason: "instr_automated_browser", error: "Blocked", instr_error: true }) : send(200, { success: true, token: "cap-ok" });
    if (req.url === "/api/auth/login") { const b = JSON.parse(raw); if (b.password !== PASS) return send(422, { message: "These credentials do not match our records." }); return send(200, { token: TOKEN }); }
    if (req.url === "/api/auth/me") return send(req.headers.authorization === `Bearer ${TOKEN}` && S.mode !== "expirou" ? 200 : 401, {});
    if (req.url.startsWith("/api/customers") && req.method !== "GET") { S.writes += 1; return send(200, {}); }
    return send(200, APP.replace("__CAP__", String(S.mode.startsWith("cap"))));
  });
});
await new Promise((ok) => srv.listen(0, "127.0.0.1", ok)); const P = `http://127.0.0.1:${srv.address().port}`;
const root = mkdtempSync(join(tmpdir(), "sigma-local-")); let n = 0;
const options = () => ({ profile: join(root, `p${n += 1}`), executablePath: chrome, headless: true, sandbox: false });
beforeEach(() => { Object.assign(S, { mode: "", posts: [], writes: 0 }); });
after(() => { srv.close(); rmSync(root, { recursive: true, force: true }); });
/** Faz o papel da pessoa: digita na página quando o programa pede. */
const person = (context, password = PASS) => async (text) => { if (!/Entre no Sigma/.test(text)) return; const page = context.pages()[0]; await page.fill('input[name="username"]', "rev"); await page.fill('input[type="password"]', password); await page.click('button[type="submit"]'); };
async function session(opts, fn) { const c = await openBrowser({ origin: P, ...opts }); try { return await fn(c); } finally { await c.close(); } }

test("bloqueio, CAP e senha têm nomes diferentes", () => {
  assert.equal(blockedAt(200), null); assert.equal(blockedAt(403).kind, "servidor_403"); assert.equal(blockedAt(403, { "cf-ray": "1" }).kind, "cloudflare_403");
  assert.equal(blockedAt(403, { "cf-mitigated": "challenge" }).kind, "cloudflare_desafio"); assert.equal(blockedAt(429).kind, "limite"); assert.equal(blockedAt(502).kind, "fora_do_ar");
  assert.deepEqual(capAnswer(200, { success: true, token: "x" }), { ok: true });
  assert.equal(capAnswer(403, { success: false, reason: "instr_automated_browser" }).automation, true); assert.equal(capAnswer(403, { success: false, reason: "expired" }).automation, false);
  assert.equal(capAnswer(500, null).reason, "http_500"); assert.doesNotMatch(JSON.stringify(capAnswer(403, { error: "token abc.def inválido" })), /abc/);
  const kind = (st, o) => loginAnswer(st, typeof o === "string" ? o : JSON.stringify(o)).kind;
  assert.equal(kind(422, { message: "The cap-token field is required." }), "cap_no_login"); assert.equal(kind(422, { errors: { twofactor_code: ["x"] } }), "duas_etapas");
  assert.equal(kind(422, { message: "These credentials do not match our records." }), "senha"); assert.equal(kind(403, "<html>"), "bloqueio_no_login"); assert.equal(kind(429, ""), "limite");
});
test("endereço: só https, sem senha no link, uma pasta por painel", () => {
  assert.equal(originOf("painel.exemplo.com/#/sign-in"), "https://painel.exemplo.com"); assert.throws(() => originOf("http://painel.exemplo.com"), /https/); assert.throws(() => originOf("https://a:b@x.com"), /senha/);
  assert.notEqual(profileOf("https://a.com"), profileOf("https://b.com"));
});
test("mapa: tira ids, endereço e dados", () => {
  assert.equal(plainRoute("#/customers/aB3xY9kLm/edit?x=1"), "#/customers/{id}/edit"); assert.equal(plainRoute("/api/customers/calculate-plan-price-and-credits"), "/api/customers/calculate-plan-price-and-credits");
  assert.equal(JSON.stringify(scrubMap({ a: "ana@x.com 85 99999-1234 https://p.com/z p.com R$ 35,00" }, ["p.com"])).match(/ana|9999|p\.com|35,00/), null);
  const part = { titles: ["Renovar Fulano"], fields: [], buttons: [{ text: "Fulano", label: "" }], tables: [{ columns: ["Usuário"] }] };
  assert.doesNotMatch(JSON.stringify(hideData([{ menu: [], main: part, dialogs: [] }], new Set(["Fulano"]))), /Fulano/);
});

test("a pessoa entra, a sessão fica no computador e vale na próxima vez", { skip }, async () => {
  const o = options();
  await session(o, async (c) => { const r = await enter(c, { origin: P, say: person(c) }); assert.equal(r.ok, true, r.text); assert.equal(r.reused, false); assert.deepEqual(r.report.loginFields, ["username", "password", "cap-token"]); assert.doesNotMatch(JSON.stringify(r.report), /secret/); });
  S.posts = []; await session(o, async (c) => { const r = await enter(c, { origin: P }); assert.equal(r.ok, true); assert.equal(r.reused, true); assert.deepEqual(S.posts, []); });
  S.mode = "expirou"; await session(o, async (c) => { let asked = false; const r = await enter(c, { origin: P, loginMs: 2500, say: (t) => { asked ||= /Entre no Sigma/.test(t); } }); assert.equal(asked, true); assert.equal(r.kind, "tempo"); });
});
test("senha errada não vira sucesso e a pessoa pode corrigir", { skip }, async () => {
  await session(options(), async (c) => { const said = []; const go = person(c, "errada"); const r = await enter(c, { origin: P, loginMs: 5000, say: async (t) => { said.push(t); await go(t); if (/não aceitou/.test(t)) { await c.pages()[0].fill('input[type="password"]', PASS); await c.pages()[0].click('button[type="submit"]'); } } }); assert.equal(r.ok, true, r.text); assert.deepEqual(said.map((t) => (/não aceitou/.test(t) ? "recusa" : "pede")), ["pede", "recusa"]); });
});
test("CAP: aprovado segue; recusou automação, para e não envia o login", { skip }, async () => {
  S.mode = "cap"; await session(options(), async (c) => { const r = await enter(c, { origin: P, say: person(c) }); assert.equal(r.ok, true, r.text); assert.deepEqual([r.report.cap.asked, r.report.cap.approved], [1, 1]); });
  S.mode = "cap-bloqueia"; S.posts = []; await session(options(), async (c) => { const r = await enter(c, { origin: P, say: person(c) }); assert.equal(r.kind, "cap_automacao"); assert.equal(r.next, NEXT_STEP.cap_automacao); assert.ok(!S.posts.includes("/api/auth/login")); });
});
test("403 para na hora; desafio da Cloudflare dá tempo para a pessoa", { skip }, async () => {
  S.mode = "403"; await session(options(), async (c) => { const t = Date.now(); const r = await enter(c, { origin: P }); assert.equal(r.kind, "servidor_403"); assert.ok(Date.now() - t < 8000); });
  S.mode = "cf"; await session(options(), async (c) => { const r = await enter(c, { origin: P, loginMs: 1500 }); assert.equal(r.kind, "cloudflare_desafio"); });
});
test("fechar a janela não trava nem vira sucesso", { skip }, async () => {
  await session(options(), async (c) => { const r = await enter(c, { origin: P, say: (t) => { if (/Entre no Sigma/.test(t)) void c.pages()[0].close(); } }); assert.equal(r.kind, "fechada"); });
});
test("mapa: anota a tela e a janela, barra o Salvar e não leva dados", { skip }, async () => {
  const o = options(); await session(o, async (c) => { assert.equal((await enter(c, { origin: P, say: person(c) })).ok, true); });
  const r = await run({ address: P, map: true, folder: root, say: () => {}, browser: { ...o, every: 150 }, finished: async (page) => { await page.waitForTimeout(700); await page.click("#new"); await page.waitForTimeout(700); await page.click("#save"); await page.waitForTimeout(400); } });
  assert.equal(S.writes, 0); assert.deepEqual(r.stopped, [{ method: "POST", route: "/api/customers/{id}/renew", fields: ["package_id"] }]);
  assert.equal(r.screens.length, 2); assert.deepEqual(r.screens[0].main.tables[0].columns, ["Usuário", "Vencimento"]); assert.equal(r.screens[0].main.tables[0].rowButtons[0].label, "Renovar"); assert.equal(r.screens[1].dialogs[0].fields[0].label, "Nome");
  const text = readFileSync(r.file, "utf8"); assert.doesNotMatch(text, /fulano|Maria|127\.0\.0\.1|secret|01\/02/); assert.match(JSON.parse(text).gerado, /^\d{4}-/);
});
