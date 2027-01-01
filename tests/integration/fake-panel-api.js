// API liberada pelo dono do Sigma (API_PAINEL_DELTATV.md), por cima do Sigma simulado: rota única em /api/deltatv e uma por função em /rotas/….
import { fakeSigma } from "./fake-sigma.js";
const CODE = { 400: "dados_invalidos", 401: "token_invalido", 402: "saldo_insuficiente", 403: "sem_permissao", 404: "nao_encontrado", 409: "duplicado", 422: "dados_invalidos", 429: "limite" };
export function fakePanelApi() {
  const s = fakeSigma(); Object.assign(s, { always200: false, bare: "", noMeta: false, single: [], seen: [], tokens: [], due: "", done: new Map(), tamper: null, hang: "", drip: "" });
  const ROUTES = { conta: ["GET", () => "/me"], dns: ["GET", () => "/me/dns"], pacotes: ["GET", (d) => `/packages?${new URLSearchParams(d)}`], clientes: ["GET", (d) => `/customers?${new URLSearchParams(d)}`],
    cliente: ["GET", (d) => `/customers/${d.id}`], cliente_por_usuario: ["GET", (d) => `/customers/by-username/${encodeURIComponent(d.username)}`], criar: ["POST", () => "/customers"], renovar: ["POST", (d) => `/customers/${d.id}/renew`],
    editar: ["PUT", (d) => `/customers/${d.id}`], apagar: ["DELETE", (d) => `/customers/${d.id}`], trocar_pacote: ["PUT", (d) => `/customers/${d.id}/package`], trocar_telas: ["PUT", (d) => `/customers/${d.id}/connections`],
    situacao: ["PUT", (d) => `/customers/${d.id}/status`], cortesia: ["POST", (d) => `/customers/${d.id}/courtesy-days`], sincronizar: ["POST", (d) => `/customers/${d.id}/resync`] };
  s.serve = (req, res, raw) => {
    let m = req.method; let path; let body = raw; let acao = ""; s.seen.push(req.headers["x-painel"] ? JSON.parse(Buffer.from(req.headers["x-painel"], "base64")) : raw ? JSON.parse(raw).painel : null); s.urls = (s.urls || "") + req.url;
    const who = s.seen.at(-1); const headers = req.headers; s.tokens.push(headers.authorization || "");
    // O token é do DeltaTV, um só; a senha é a do painel de cada revenda.
    const refuse = (erro) => { res.writeHead(s.always200 ? 200 : 401, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: false, erro })); };
    if (req.url === "/api/deltatv" || req.url.startsWith("/rotas/")) { if (headers.authorization !== `Bearer ${s.token}`) return refuse("token_invalido"); if (who?.senha !== "SENHA-1") return refuse("login_invalido"); }
    if (req.url === "/api/deltatv") {
      const b = JSON.parse(raw); s.single.push({ ...b, m }); acao = b.acao; const [method, to] = ROUTES[b.acao]; m = method; path = to(b.dados); const { id: _id, ...rest } = b.dados; body = m === "GET" || m === "DELETE" ? "" : JSON.stringify(rest);
    } else if (req.url.startsWith("/rotas/")) path = req.url.slice(6);
    if (!path || s.lost) { res.writeHead(404, { "content-type": "application/json" }); return res.end('{"message":"The route could not be found."}'); }
    const key = req.headers["idempotency-key"] || (s.single.at(-1)?.id_pedido && req.url === "/api/deltatv" ? s.single.at(-1).id_pedido : ""); const change = m !== "GET";
    if (s.hang && s.hang === acao) return undefined; // recebeu e nunca respondeu
    if (s.drip && s.drip === acao) { res.writeHead(200, { "content-type": "application/json" }); const t = setInterval(() => res.write(" "), 50); res.on("close", () => clearInterval(t)); return undefined; }
    if (change && key && s.done.has(key)) { const [st, text] = s.done.get(key); res.writeHead(st, { "content-type": "application/json" }); return res.end(text); } // contrato: pedido já executado devolve a mesma resposta
    const out = { writeHead(st, h) { out.st = st; out.h = h; }, end(text) {
      const j = JSON.parse(text); let st = out.st; let o = st < 400 ? { ok: true, ...j } : { ok: false, erro: CODE[st], mensagem: Object.values(j.errors || {}).flat()[0] || j.message };
      if (s.bare && s.bare === acao) { s.bare = ""; o = { ok: false }; st = 200; }
      if (path === "/me" && o.ok) o.data = { credits: o.data.creditsBalance, ...(s.due ? { expires_at: s.due } : {}) };
      if (s.noMeta) delete o.meta;
      if (s.always200 && st < 500) st = 200;
      if (change && key && o.ok) s.done.set(key, [st, JSON.stringify(o)]);
      const t = s.tamper?.(acao, structuredClone(o), st); if (t) { o = t.o ?? o; st = t.st ?? st; }
      res.writeHead(st, out.h); res.end(JSON.stringify(o));
    } };
    if (change && key && s.drop) { const was = s.drop; const size = s.customers.length; queueMicrotask(() => { if (was && !s.drop) s.done.set(key, [200, JSON.stringify({ ok: true, data: s.customers.length > size ? s.customers.at(-1) : s.customers.find((c) => path.includes(`/${c.id}`)) })]); }); }
    s.handle({ url: `/api/reseller-api/v1${path}`, method: m, headers, socket: req.socket }, out, body);
  };
  return s;
}
