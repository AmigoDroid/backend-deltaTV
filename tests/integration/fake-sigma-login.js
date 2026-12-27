// Sigma pela tela do painel (usuário e senha), nos formatos lidos do mapa de rotas. Os clientes e pacotes são os do fakeSigma.
import { fakeSigma } from "./fake-sigma.js";
// Tela de login: anota as teclas e o clique. Modo "widget": o botão só libera depois de uma verificação que a pessoa teria de resolver.
const PAGE = (mode) => `<!doctype html><title>Sigma</title><form><input name="username"><input type="password" name="password">${mode === "widget" ? '<div class="cf-turnstile">Confirme que é humano</div>' : ""}
<button type="button">Mostrar</button><button type="submit"${mode === "widget" ? " disabled" : ""}>Entrar</button></form><script>
const f = document.querySelector("form"), keys = []; f.addEventListener("keydown", () => keys.push(performance.now()));
f.addEventListener("submit", (e) => { e.preventDefault(); const at = performance.now(); fetch("/api/auth/login", { method: "POST", headers: { "content-type": "application/json", "x-pace": JSON.stringify({ keys, at }) },
  body: JSON.stringify({ username: f.username.value, password: f.password.value }) }); });</script>`;
export function fakeSigmaLogin() {
  const inner = fakeSigma();
  const s = { inner, user: "rev", pass: "senha-forte-1", mode: "", pages: 0, logins: 0, logouts: 0, live: new Set(), calls: [], n: 0 };
  s.reset = () => { inner.reset(); Object.assign(s, { mode: "", odd: false, pages: 0, logins: 0, logouts: 0, calls: [] }); };
  s.handle = (req, res, raw) => {
    const u = new URL(req.url, "http://x"); if (u.pathname === "/") { s.pages += 1; if (s.mode === "403" || s.mode === "cloudflare") { res.writeHead(403, { "content-type": "text/html", ...(s.mode === "cloudflare" ? { "cf-mitigated": "challenge" } : {}) }); res.end("<title>Just a moment...</title>"); return true; } res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(PAGE(s.mode)); return true; }
    if (!u.pathname.startsWith("/api/") || u.pathname.startsWith("/api/reseller-api")) return false;
    const p = u.pathname.slice(4); const m = req.method; const b = raw ? JSON.parse(raw) : {}; s.calls.push({ m, p, b, q: Object.fromEntries(u.searchParams), h: req.headers });
    const send = (st, o) => { res.writeHead(st, { "content-type": "application/json" }); res.end(JSON.stringify(o)); return true; };
    if (p === "/auth/login") {
      s.logins += 1;
      if (s.mode === "captcha") return send(422, { message: "The cap-token field is required.", errors: { "cap-token": ["The cap-token field is required."] } });
      if (s.mode === "2fa") return send(422, { message: "Two factor code required.", errors: { twofactor_code: ["Informe o código."] } });
      if (b.username !== s.user || b.password !== s.pass) return send(422, { message: "These credentials do not match our records." });
      const token = `sess-${s.n += 1}`; s.live.add(token); return send(200, { id: "Me1", username: s.user, token, servers_dns: { SrvA: "http://meu-dns.example.test:8080", SrvB: "" } });
    }
    const token = String(req.headers.authorization || "").slice(7); if (!s.live.has(token)) return send(401, { message: "Unauthenticated." });
    if (p === "/auth/logout") { s.logouts += 1; s.live.delete(token); return send(200, {}); }
    if (p === "/auth/me") return send(200, { id: "Me1", username: s.user, credits: inner.credits, membership_active: "YES", membership_total: 15000, membership_expiry_date: "2030-02-10T00:00:00", membership_expiry_date_days: 900 });
    if (p === "/packages") return send(403, { message: "This action is unauthorized." });
    if (p === "/servers") return send(200, { data: ["SrvA", "SrvB"].map((id) => ({ id, name: id === "SrvA" ? "Servidor A" : "Servidor B", status: "ACTIVE", dns_list: `http://dns-${id.toLowerCase()}.example.test`, packages: inner.packages.filter((x) => x.server_id === id) })), meta: { current_page: 1, last_page: 1, total: 2 } });
    const [root, id, act] = p.split("/").filter(Boolean); if (root !== "customers") return send(404, { message: "Not found" });
    if (m === "GET" && !id && u.searchParams.get("username")) { const hit = inner.customers.filter((c) => c.username.includes(u.searchParams.get("username"))); return send(200, { data: hit, meta: { current_page: 1, last_page: 1, total: hit.length } }); }
    const c = inner.customers.find((x) => x.id === id && !x.deleted_at);
    if (m === "PUT" && act === "toggle-status" && c) { c.status = c.status === "ACTIVE" ? "INACTIVE" : "ACTIVE"; return send(200, { data: c }); }
    if (m === "PUT" && !act && c) { if (!b.server_id || !b.package_id || !b.username) return send(422, { message: "The server id field is required." }); Object.assign(c, b, s.odd ? { plan_price: 1 } : {}); return send(200, { data: c }); }
    // O resto tem a mesma resposta: reaproveita o painel simulado, trocando o nome do tamanho da página.
    const q = new URLSearchParams(u.searchParams); if (q.has("perPage")) { q.set("per_page", q.get("perPage")); q.delete("perPage"); }
    return inner.handle({ ...req, method: m, url: `/api/reseller-api/v1${p}${q.size ? `?${q}` : ""}`, headers: { authorization: `Bearer ${inner.token}` }, socket: req.socket }, res, raw);
  };
  return s;
}
