// Sigma simulado com a interface que o mapa das telas mostrou: tabela, menu Ações, janela Renovar, Teste Rápido, 20 por página e Pesquisar.
import http from "node:http";
const PAGE = `<!doctype html><meta charset="utf-8"><style>.el-dropdown-menu,[role=listbox]{border:1px solid}</style><body><script>
const api = (m, p, b) => fetch(p, { method: m, headers: { authorization: "Bearer " + (localStorage.t || ""), "content-type": "application/json" }, body: b && JSON.stringify(b) });
const el = (html) => { const d = document.createElement("div"); d.innerHTML = html.trim(); return d.firstChild; }; let per = 20, find = "", timer;
async function login(e) { e.preventDefault(); const f = e.target, r = await api("POST", "/api/auth/login", { username: f.username.value, password: f.password.value }); if (r.ok) { localStorage.t = (await r.json()).token; location.hash = "#/dashboard"; } }
async function show() { document.body.innerHTML = ""; if (!localStorage.t || !(await api("GET", "/api/auth/me")).ok) { location.hash = "#/sign-in"; document.body.innerHTML = '<form><input name="username"><input type="password" name="password"><button type="submit">Entrar</button></form>'; document.forms[0].onsubmit = login; return; }
  if (location.hash === "#/dashboard") return dash(); if (location.hash === "#/customers") return list(); location.hash = "#/dashboard"; }
async function dash() { document.body.innerHTML = '<h1>Dashboard</h1><h3>Teste Rápido</h3><div id="t"></div>'; const j = await (await api("GET", "/api/servers")).json(); if (!window.t) return;
  for (const s of j.data) { t.append(el("<button type=button>" + s.name + "</button>")); for (const p of s.packages.filter((x) => x.is_trial === "YES")) { const b = el("<button type=button> " + p.name + " </button>"); b.onclick = () => api("POST", "/api/customers", { server_id: s.id, package_id: p.id, trial_hours: 4, connections: 1 }).catch(() => {}); t.append(b); } } }
async function list() { document.body.innerHTML = '<h1>Clientes</h1><input type="text" placeholder="Pesquisar"><button id="view">Mudar para Tabela</button><div id="l"></div><input id="items-per-page" name="items-per-page" role="combobox" value="20" readonly>'; per = 20; find = "";
  const q = document.querySelector('[placeholder="Pesquisar"]'); q.oninput = () => { clearTimeout(timer); timer = setTimeout(() => { find = q.value; load(); }, 300); };
  view.onclick = () => { l.dataset.table = 1; view.textContent = "Mudar para Cards"; draw(); };
  document.getElementById("items-per-page").onclick = () => { const b = el('<ul role="listbox"><li role="option">20</li><li role="option">50</li><li role="option">100</li></ul>'); for (const o of b.children) o.onclick = () => { per = Number(o.textContent); b.remove(); load(); }; document.body.append(b); }; load(); }
let rows = []; async function load() { const r = await api("GET", "/api/customers?page=1&username=" + encodeURIComponent(find) + "&perPage=" + per); if (r.ok && window.l) { rows = (await r.json()).data; draw(); } }
function draw() { if (!l.dataset.table) { l.innerHTML = rows.map((c) => "<div class=card>" + c.username + "</div>").join(""); return; }
  l.innerHTML = "<table><thead><tr><th>Usuário</th><th>Ações</th></tr></thead><tbody></tbody></table>"; for (const c of rows) { const tr = document.createElement("tr"); tr.innerHTML = '<td><span class="align-text-top"><a href="#">' + c.username + '</a></span><small>' + c.name + '</small></td><td><button aria-label="Editar">e</button><button role="button" aria-haspopup="menu"><span>Ações</span></button></td>';
    tr.querySelector("[aria-haspopup]").onclick = () => { const m = el('<ul role="menu"><li role="menuitem">Editar</li><li role="menuitem">Renovar</li><li role="menuitem">Renovar em Confiança</li><li role="menuitem">Excluir</li></ul>'); m.children[1].onclick = () => { m.remove(); renew(c); }; m.children[2].onclick = m.children[3].onclick = () => api("DELETE", "/api/customers/" + c.id); document.body.append(m); }; l.querySelector("tbody").append(tr); } }
async function renew(c) { const mode = window.MODE; const d = el('<div role="dialog"><h2>Renovar</h2><input name="package_id" role="combobox" value="x"><label for="customer-manual-reference">Referência</label><input id="customer-manual-reference"><button type="button">Cancelar</button><button type="submit" disabled> Renovar </button></div>'); document.body.append(d);
  const r = await api("POST", "/api/customers/" + c.id + "/calculate-renew-credits", { package_id: c.package_id, connections: c.connections }); const b = d.querySelector("[type=submit]"); if (!r.ok) return; b.disabled = false;
  const body = { package_id: mode === "outro-pacote" ? "P9" : c.package_id, connections: c.connections }; b.onclick = () => { const go = () => api("POST", "/api/customers/" + c.id + "/renew", body).then((x) => x.ok && d.remove()).catch(() => {}); go(); if (mode === "envia-duas") go(); }; }
onhashchange = show; show();</script>`;
export const SIGMA_TOKEN = "sessao-secreta-do-sigma";
const iso = (d) => new Date(Date.now() + d * 86400e3).toISOString();
export function sigmaTela() {
  const s = { mode: "", session: true, writes: [], n: 0 };
  s.reset = (more = 0) => { Object.assign(s, { mode: "", session: true, writes: [] }); s.customers = ["ana01", "ana010", "bia02"].map((u, i) => ({ id: `C${i}`, username: u, password: `pw-${u}`, whatsapp: "5585999990000", name: `Nome ${u}`, server_id: "S1", package_id: "P1", package: "Mensal", server: "A", connections: 1, status: "ACTIVE", is_trial: "NO", expires_at: iso(5 + i) }));
    for (let i = 0; i < more; i += 1) s.customers.push({ ...s.customers[2], id: `X${i}`, username: `outro${i}` }); };
  s.reset();
  s.server = http.createServer((req, res) => { let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
    const u = new URL(req.url, "http://x"); const send = (st, o) => { res.writeHead(st, { "content-type": typeof o === "string" ? "text/html" : "application/json" }); res.end(typeof o === "string" ? o : JSON.stringify(o)); }; const b = raw ? JSON.parse(raw) : {}; const m = req.method; const p = u.pathname;
    if (!p.startsWith("/api/")) return send(200, `<script>window.MODE=${JSON.stringify(s.mode)}</script>${PAGE}`);
    if (p === "/api/auth/login") { s.session = true; return send(200, { token: SIGMA_TOKEN }); }
    if (!s.session || req.headers.authorization !== `Bearer ${SIGMA_TOKEN}`) return send(401, {});
    if (p === "/api/auth/me") return send(200, {});
    if (p === "/api/servers") return send(200, { data: [{ id: "S1", name: "🚀 ROUND 🚀", packages: [{ id: "T1", name: "TESTE C/ADULTOS 🔞", is_trial: "YES" }, { id: "T2", name: "TESTE SEM ADULTOS", is_trial: "YES" }, { id: "P1", name: "Mensal", is_trial: "NO" }] }, { id: "S2", name: "RED", packages: [{ id: "T3", name: "TESTE REPETIDO", is_trial: "YES" }] }, { id: "S3", name: "BLUE", packages: [{ id: "T4", name: "TESTE REPETIDO", is_trial: "YES" }] }], meta: { total: 3 } });
    if (/calculate-/.test(p)) return s.mode === "sem-credito" ? send(422, {}) : send(200, { credits: 1 });
    if (m !== "GET") s.writes.push({ m, p, b });
    const id = p.split("/")[3]; const c = s.customers.find((x) => x.id === id);
    if (m === "POST" && /\/renew$/.test(p)) { if (s.mode === "recusa") return send(402, { message: "Créditos insuficientes" }); if (s.mode !== "mente") c.expires_at = new Date(Math.max(Date.parse(c.expires_at), Date.now()) + 30 * 86400e3).toISOString(); if (s.mode === "cai") { res.writeHead(200, { "content-type": "application/json", "content-length": 500 }); res.write("{"); return setTimeout(() => req.socket.destroy(), 50); } /* com a resposta começada: sem nenhum byte, o próprio Chrome reenviaria */ return send(200, { data: c }); }
    if (m === "POST" && p === "/api/customers") { const made = { ...s.customers[0], id: `N${s.n += 1}`, username: `teste${s.n}`, password: "pw-teste", name: "", package_id: b.package_id, is_trial: "YES", expires_at: iso(0.2) }; if (s.mode !== "mente") s.customers.unshift(made); return send(201, { data: made }); }
    if (m === "GET" && p === "/api/customers") { const f = u.searchParams.get("username"); const per = Number(u.searchParams.get("perPage")); const all = s.customers.filter((x) => !f || x.username.includes(f)); return send(200, { data: all.slice(0, per), meta: { current_page: 1, last_page: Math.ceil(all.length / per), total: all.length } }); }
    send(404, {});
  }); });
  return s;
}
