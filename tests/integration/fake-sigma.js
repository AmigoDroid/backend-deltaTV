// Sigma simulado conforme o OpenAPI oficial da API de Revenda (v1): token, permissões, páginas, limite e erros.
const DAY = 86400;
export function fakeSigma() {
  const s = { token: "TOK-SIGMA", scopes: null, forbid: "", limit: 0, drop: "", stuck: false, slowPage: 0, calls: [], customers: [], credits: 50, plug: "active", n: 100,
    packages: [
      { id: "Pk1A", server_id: "SrvA", server: "Servidor A", name: "Completo", is_trial: "NO", is_adult: false, credits: 1, duration: 1, duration_in: "MONTHS", connections: 1, status: "ACTIVE", plan_price: 3500 },
      { id: "Pk1X", server_id: "SrvA", server: "Servidor A", name: "Completo com adulto", is_trial: "NO", is_adult: true, credits: 1, duration: 1, duration_in: "MONTHS", connections: 1, status: "ACTIVE", plan_price: 3500 },
      { id: "Pk3A", server_id: "SrvA", server: "Servidor A", name: "Trimestral", is_trial: "NO", is_adult: false, credits: 3, duration: 90, duration_in: "DAYS", connections: 1, status: "ACTIVE", plan_price: 9000 },
      { id: "PkTA", server_id: "SrvA", server: "Servidor A", name: "Teste", is_trial: "YES", is_adult: false, credits: 0, duration: 4, duration_in: "HOURS", connections: 1, status: "ACTIVE", plan_price: 0 },
      { id: "Pk1B", server_id: "SrvB", server: "Servidor B", name: "Completo", is_trial: "NO", is_adult: false, credits: 1, duration: 1, duration_in: "MONTHS", connections: 2, status: "ACTIVE", plan_price: 4000 },
    ] };
  const iso = (sec) => new Date(sec * 1000).toISOString(); const now = () => Math.floor(Date.now() / 1000);
  const span = (p) => (p.duration_in === "MONTHS" ? p.duration * 30 : p.duration_in === "DAYS" ? p.duration : 1) * DAY;
  s.add = (over = {}) => {
    const p = s.packages.find((x) => x.id === (over.package_id || "Pk1A")); s.n += 1;
    const c = { id: `Cst${s.n}`, server_id: p.server_id, server: p.server, package_id: p.id, package: p.name, username: `u${s.n}`, password: `s-${s.n}`, name: null, whatsapp: null, note: null, status: "ACTIVE", is_trial: p.is_trial, connections: p.connections,
      deleted_at: null, expires_at: iso(now() + 5 * DAY), plan_price: 3500, m3u_url: "", ...over };
    c.m3u_url ||= `http://dns-${p.server_id.toLowerCase()}.example.test:8080/get.php?username=${c.username}&password=${c.password}&type=m3u_plus`;
    s.customers.push(c); return c;
  };
  s.reset = () => Object.assign(s, { scopes: null, forbid: "", limit: 0, drop: "", stuck: false, calls: [], customers: [], credits: 50, plug: "active" });
  const pageOf = (rows, u) => { const per = Math.min(100, Number(u.searchParams.get("per_page")) || 25); const page = Number(u.searchParams.get("page")) || 1; return { data: rows.slice((page - 1) * per, page * per), meta: { current_page: page, per_page: per, total: rows.length, last_page: Math.max(1, Math.ceil(rows.length / per)) } }; };
  s.handle = (req, res, raw) => {
    const u = new URL(req.url, "http://x"); if (!u.pathname.startsWith("/api/reseller-api/v1")) return false;
    const p = u.pathname.slice(20); const m = req.method; const b = raw ? JSON.parse(raw) : {};
    const send = (st, o, h = {}) => { res.writeHead(st, { "content-type": "application/json", ...h }); res.end(JSON.stringify(o)); };
    s.calls.push({ m, p, b });
    if (req.headers.authorization !== `Bearer ${s.token}`) { send(401, { message: "Unauthenticated." }); return true; }
    if (s.limit > 0) { s.limit -= 1; send(429, { message: "Too Many Attempts." }, { "retry-after": "1", "x-ratelimit-remaining": "0" }); return true; }
    if (s.forbid) { send(403, { error: s.forbid, message: "Forbidden" }); return true; }
    const parts = p.split("/").filter(Boolean); const act = parts[2];
    const scope = p === "/me" ? "me.read" : p === "/me/dns" ? "me.dns.read" : p === "/packages" ? "packages.read" : m === "GET" ? "customers.read" : m === "DELETE" ? "customers.delete" : !parts[1] ? "customers.create"
      : { renew: "customers.renew", package: "customers.change-package", connections: "customers.change-connections", "courtesy-days": "customers.courtesy-days", resync: "customers.resync" }[act] || "customers.update";
    if (s.scopes && !s.scopes.includes(scope)) { send(403, { error: "insufficient_scope", message: "Token lacks scope" }); return true; }
    const done = (st, data) => { if (s.drop === `${m} ${act || parts[0]}`) { s.drop = ""; req.socket.destroy(); } else send(st, { data }); return true; };
    if (p === "/me") return done(200, { id: "Me1", username: "rev", creditsBalance: s.credits, integrationStatus: [{ key: "resellerApi", status: s.plug, expiresAt: "2030-01-05T03:00:00Z" }],
      membership: { membership_active: "YES", membership_type: "FIXED", membership_expiry_date: "2030-02-10", membership_expiry_at: "2030-02-11T02:59:59Z", membership_expiry_date_days: 900, membership_total: 15000, membership_amount_locked: false } });
    if (p === "/me/dns") return done(200, [{ server_id: "SrvA", server_name: "Servidor A", dns: "http://dns-srva.example.test:8080", inherited_dns: "http://pai.example.test" }, { server_id: "SrvB", server_name: "Servidor B", dns: null, inherited_dns: "http://dns-srvb.example.test" }]);
    if (p === "/packages") { send(200, pageOf(s.packages, u)); return true; }
    if (p === "/customers" && m === "GET") { send(200, pageOf([...s.customers].reverse(), u)); return true; }
    if (parts[1] === "by-username") { const hit = s.customers.filter((c) => c.username === decodeURIComponent(parts[2]) && !c.deleted_at); if (hit.length === 1) send(200, { data: hit[0] }); else send(hit.length ? 409 : 404, { message: hit.length ? "Ambiguous" : "Not found" }); return true; }
    if (p === "/customers" && m === "POST") {
      const pk = s.packages.find((x) => x.id === b.package_id && x.server_id === b.server_id); if (!pk) { send(422, { message: "invalid", errors: { package_id: ["Pacote inválido."] } }); return true; }
      if (s.customers.some((c) => c.username === b.username)) { send(409, { message: "Username already taken." }); return true; }
      if (s.credits < pk.credits * (b.connections || 1)) { send(402, { message: "Insufficient credits." }); return true; }
      s.credits -= pk.credits * (b.connections || 1);
      return done(201, s.add({ ...b, expires_at: iso(now() + span(pk)) }));
    }
    const c = s.customers.find((x) => x.id === parts[1] && !x.deleted_at); if (!c) { send(404, { message: "Not found" }); return true; }
    if (m === "GET") { send(200, { data: c }); return true; }
    if (m === "DELETE") { c.deleted_at = iso(now()); return done(200, { deleted_at: c.deleted_at }); }
    const setPack = (id) => { const pk = s.packages.find((x) => x.id === id && x.server_id === c.server_id && x.is_trial === "NO"); if (pk) Object.assign(c, { package_id: pk.id, package: pk.name }); return pk; };
    if (act === "renew") {
      const pk = b.package_id ? setPack(b.package_id) : s.packages.find((x) => x.id === c.package_id); if (!pk || pk.is_trial === "YES") { send(400, { message: "Trial package cannot be renewed." }); return true; }
      if (s.credits < pk.credits * c.connections) { send(402, { message: "Insufficient credits." }); return true; }
      if (!s.stuck) { s.credits -= pk.credits * c.connections; const from = c.is_trial === "YES" ? now() : Math.max(now(), Date.parse(c.expires_at) / 1000); Object.assign(c, { is_trial: "NO", status: "ACTIVE", expires_at: iso(from + span(pk)) }); }
      return done(200, c);
    }
    if (act === "package") { if (!setPack(b.package_id)) { send(422, { message: "Pacote inválido." }); return true; } return done(200, c); }
    if (act === "connections") { c.connections = b.connections; return done(200, c); }
    if (act === "courtesy-days") { c.expires_at = iso(Date.parse(c.expires_at) / 1000 + b.days * DAY); return done(200, c); }
    if (act === "resync") return done(200, c);
    Object.assign(c, b); return done(200, c);
  };
  return s;
}
