// Script que mapeia o painel Sigma: só lê, não insiste no login e não deixa dado da conta no arquivo.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
process.env.SIGMA_PAUSA = "0";
const { mapear, routesIn, scriptsIn, shape } = await import("../../scripts/mapear-sigma.mjs");
const USER = "revendaluciano", PASS = "S3nha!Forte", TOKEN = "tok_abcdefghijklmnopqrstuvwxyz123456";
const MAIN = 'const a=()=>import("./customers-9f.js");const A=X.create({baseURL:"/api"});async function l(e){return A.post("/auth/login",{username:e.username,password:e.password,twofactor_code:e.code})}A.get("/auth/me");A.post("/auth/logout");new Map().get("abc");const deps=["assets/pack-1a.js"]';
const CUST = 'export const f=e=>c.get("/customers",{params:e}),g=e=>c.get(`/customers/${e.id}`),r=(e,t)=>c.post(`/customers/${e.id}/renew`,{package_id:t.package_id,connections:1}),d=e=>c.delete(`/customers/${e}`),x=()=>c.get("/customers/export"),k=()=>c.get("/customers/sync")';
const PACK = 'c.get("/packages");c.get("/servers");c({url:"/customers",method:"post",data:{server_id:1}})';
async function panel(opts = {}) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
      const path = req.url.split("?")[0], json = (code, j) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(j)); }, js = (t) => { res.writeHead(200, { "content-type": "text/javascript" }); res.end(t); };
      calls.push({ m: req.method, p: path, b: raw ? JSON.parse(raw) : null });
      if (opts.cloudflare) { res.writeHead(403, { "cf-mitigated": "challenge" }); return res.end("<title>Just a moment...</title>"); }
      if (path === "/") { res.writeHead(200, { "content-type": "text/html" }); return res.end('<title>Sigma</title><script type="module" src="/assets/index-1.js"></script>'); }
      if (path === "/assets/index-1.js") return js(MAIN); if (path === "/assets/customers-9f.js") return js(CUST); if (path === "/assets/pack-1a.js") return js(PACK);
      if (path === "/api/auth/login") {
        const b = JSON.parse(raw);
        if (opts.captcha) return json(422, { message: "O campo captcha é obrigatório.", errors: { captcha: ["obrigatório"] } });
        if (b.password !== PASS) return json(422, { message: "Credenciais inválidas" });
        if (opts.twofactor && b.twofactor_code !== "123456") return json(422, { message: "two factor code required", errors: { twofactor_code: ["required"] } });
        return json(200, { token: TOKEN, user: { id: "u1", username: USER } });
      }
      if (path.startsWith("/api/")) {
        if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { message: "Unauthenticated." });
        if (path === "/api/auth/me") return json(200, { id: "u1", username: USER, email: "eu@example.com", credits: 12 });
        if (path === "/api/customers") return json(200, { data: [{ id: "CLI1", username: "cliente01", password: "segredo99", name: "João da Silva", whatsapp: "5585999998888", status: "ACTIVE", expires_at: "2026-12-30T10:00:00Z", package_id: null }, { id: "CLI2", username: "cliente02", password: "x", name: "", package_id: "PK9" }], meta: { total: 2, last_page: 1 } });
        if (path === "/api/customers/CLI1") return json(200, { data: { id: "CLI1", m3u_url: "http://dns.secreto.example/get.php?username=cliente01" } });
        if (path === "/api/packages") return json(200, { data: [{ id: "PK9", name: "Mensal", duration: 1, duration_in: "MONTHS", credits: 1.5, is_trial: "NO" }] });
        return json(404, { message: "Not found" });
      }
      res.writeHead(200, { "content-type": "text/html" }); res.end("<html></html>"); // o painel devolve a página para qualquer endereço
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${srv.address().port}`, calls, close: () => srv.close() };
}
const run = async (opts, input = {}) => { const p = await panel(opts); try { return { ...(await mapear({ address: `${p.url}/#/login`, username: USER, password: PASS, log: () => {}, ...input })), calls: p.calls, url: p.url }; } finally { p.close(); } };
const logins = (r) => r.calls.filter((c) => c.p.endsWith("/login"));

test("acha as rotas no código, inclusive nos arquivos carregados depois", () => {
  assert.deepEqual(routesIn(CUST).map((r) => `${r.method} ${r.path.replace(/\{\w+\}/, "{}")}`), ["GET /customers", "GET /customers/{}", "POST /customers/{}/renew", "DELETE /customers/{}", "GET /customers/export", "GET /customers/sync"]);
  assert.ok(!routesIn(MAIN).some((r) => r.path === "abc")); assert.ok(routesIn(PACK).some((r) => r.method === "POST" && r.path === "/customers"));
  assert.ok(scriptsIn(MAIN, "https://p.example/assets/index-1.js").includes("https://p.example/assets/customers-9f.js")); assert.deepEqual(scriptsIn('import("https://outro.example/x.js")', "https://p.example/"), []);
});
test("código pesado, com fonte embutida, não trava", () => {
  let big = ""; while (big.length < 2_000_000) big += Math.random().toString(36).slice(2);
  const began = Date.now(), found = routesIn(`(0,e.z)().get("/packages");const f="data:font/woff2;base64,${big}";c.get("/customers")`); assert.deepEqual(found.map((r) => r.path), ["/packages", "/customers"]); assert.ok(Date.now() - began < 2000);
});
test("entra, lê só consultas, nunca altera e não vaza nada", async () => {
  const r = await run(); assert.equal(r.ok, true, JSON.stringify(r.report.avisos)); assert.equal(r.report.login.rota, "/api/auth/login"); assert.match(r.report.login.sessao, /Bearer/); assert.equal(logins(r).length, 1);
  assert.deepEqual([...new Set(r.calls.filter((c) => c.m !== "GET").map((c) => `${c.m} ${c.p}`))], ["POST /api/auth/login", "POST /api/auth/logout"]); // nenhuma outra escrita
  assert.ok(!r.calls.some((c) => /export|sync|renew/.test(c.p)));
  const text = JSON.stringify(r.report); for (const bad of [USER, PASS, TOKEN, "127.0.0.1", "cliente01", "segredo99", "João", "5585999998888", "eu@example.com", "dns.secreto", "CLI1"]) assert.ok(!text.includes(bad), bad);
  const list = r.report.leitura.find((x) => x.rota === "/api/customers"); assert.equal(list.formato.data["[lista]"], 2); assert.equal(list.formato.data.item.status, 'texto "ACTIVE"'); assert.match(list.formato.data.item.expires_at, /^data/); assert.match(list.formato.data.item.package_id, /texto/);
  assert.ok(r.report.leitura.some((x) => x.rota === "/api/customers/{id}" && x.status === 200)); assert.equal(r.report.leitura.find((x) => x.rota === "/api/packages").formato.data.item.duration_in, 'texto "MONTHS"');
  const renew = r.report.rotas.find((x) => /renew$/.test(x.rota)); assert.match(renew.trecho, /package_id/); assert.match(renew.chamada, /não chamada/);
});
test("senha errada: uma tentativa só; captcha e Cloudflare: para e avisa", async () => {
  let r = await run({}, { password: "errada" }); assert.equal(r.ok, false); assert.equal(logins(r).length, 1); assert.match(r.report.avisos.join(), /não aceitou o login/); assert.ok(r.report.rotas.length > 5);
  r = await run({ captcha: true }); assert.equal(r.ok, false); assert.equal(logins(r).length, 1); assert.equal(r.report.login.exigeCaptcha, true);
  await assert.rejects(run({ cloudflare: true }), /Cloudflare/);
});
test("teste de login: uma tentativa, só usuário e senha, sem inventar captcha", async () => {
  let r = await run({}, { onlyLogin: true }); assert.equal(r.ok, true); assert.deepEqual(Object.keys(logins(r)[0].b).sort(), ["password", "username"]); assert.deepEqual(r.calls.map((c) => `${c.m} ${c.p}`), ["GET /", "POST /api/auth/login", "POST /api/auth/logout"]);
  r = await run({ captcha: true }, { onlyLogin: true }); assert.equal(r.ok, false); assert.equal(r.report.login.exigeCaptcha, true); assert.equal(logins(r).length, 1);
});
test("duas etapas: pede o código e continua", async () => {
  const r = await run({ twofactor: true }, { askCode: async () => "123456" }); assert.equal(r.ok, true, JSON.stringify(r.report.avisos)); assert.equal(r.report.login.duasEtapas, true); assert.equal(logins(r).length, 2); assert.ok(!JSON.stringify(r.report).includes("123456"));
  assert.equal((await run({ twofactor: true })).ok, false);
});
test("formato: esconde valores e guarda só o que ajuda", () => {
  assert.deepEqual(shape({ a: true, n: 1.5, phone: "ATIVO", status: "ACTIVE", vazio: "", quando: "2026-01-02" }), { a: "sim/não (true)", n: "número com vírgula", phone: "texto (5, sem espaço)", status: 'texto "ACTIVE"', vazio: "texto vazio", quando: "data (0000-00-00)" });
});
