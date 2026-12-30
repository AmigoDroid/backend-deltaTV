/*
 * Painel Deadpool (deadpool.sbs): PHP com sessão por cookie (PHPSESSID) e formulários com csrf. Não tem API: os clientes são lidos da página
 * clients.php, e quem confirma cada gravação é a lista lida de novo.
 *   criar: POST clients.php action=create     editar: action=update (grava a ficha inteira, sem o vencimento)
 *   bloquear: action=toggle_status (INVERTE a situação; por isso ela é lida antes)
 *   teste: POST dashboard.php action=quick_test { plan_id } (responde JSON com o acesso e o vencimento)
 *   pacotes: GET clients.php?action=get_server_packages&server_id=N
 *   renovar: action=renew { client_id, renew_mode, expiry_date }: o painel recebe a DATA nova, então ela é calculada aqui a partir da atual
 * Não há prova de que a lista venha inteira numa página,
 * então "não achei" aqui NUNCA quer dizer que a lista do cliente foi apagada (não usar RENEW_LINE_NOT_FOUND).
 */
import { createHash } from "node:crypto";
import { AppError } from "../../shared/errors.js";
import { addMonthsSec, sleep } from "./panel-renew.util.js";
import { form, panelSays, request } from "./trial-generator.service.js";

export const DEADPOOL_URL = "https://deadpool.sbs";
const origin = (cfg) => new URL(cfg.url || DEADPOOL_URL).origin;
const strange = (why) => new AppError(502, "RENEW_PANEL_ANSWER", why);
const layout = () => new AppError(502, "PANEL_LAYOUT", "Entrei no painel, mas não reconheci a lista de clientes dele. Nada foi alterado. Avise o suporte do DeltaTV.");

/* ---------- leitura da página ---------- */
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (t) => String(t).replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (all, k) => {
  if (k[0] !== "#") return ENT[k.toLowerCase()] ?? all;
  const n = /^#x/i.test(k) ? parseInt(k.slice(2), 16) : Number(k.slice(1));
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
});
/** Etiquetas de um trecho: [{ tag, attrs }]. */
function tagsOf(html) {
  return [...html.matchAll(/<([a-z][\w-]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>]+))?|\s*\/)*)\s*>/gi)].map(([, tag, raw]) => ({ tag: tag.toLowerCase(),
    attrs: Object.fromEntries([...raw.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g)].map(([, k, a, b, c]) => [k.toLowerCase(), decode(a ?? b ?? c ?? "")])) }));
}
const clean = (html) => html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "");
const inputOf = (html, name) => tagsOf(html).find((t) => t.tag === "input" && t.attrs.name === name)?.attrs.value;
const formOf = (html, action) => [...html.matchAll(/<form\b[\s\S]*?<\/form>/gi)].map((m) => m[0]).find((f) => inputOf(f, "action") === action) || "";
/** Opções de um <select>: [{ value, text, selected }]. */
function optionsOf(html, name) {
  const s = [...html.matchAll(/<select\b[^>]*>[\s\S]*?<\/select>/gi)].map((m) => m[0]).find((x) => tagsOf(x)[0]?.attrs.name === name) || "";
  return [...s.matchAll(/(<option\b[^>]*>)([^<]*)/gi)].map(([, open, text]) => { const a = tagsOf(open)[0]?.attrs || {}; return { value: a.value ?? decode(text).trim(), text: decode(text).trim(), selected: "selected" in a }; });
}

const ALIAS = { id: "id", name: "name", username: "username", password: "password", max_connections: "screens", connections: "screens", status: "status", package_id: "packageId", package_name: "package", server_id: "serverId",
  expiry_date: "until", expires_at: "until", exp_date: "until", expiry: "until" };
const put = (row, key, value) => {
  const k = ALIAS[String(key).toLowerCase().replace(/^data-/, "").replace(/-/g, "_").replace(/^client_/, "")];
  if (k && value !== null && typeof value !== "object" && row[k] === undefined && String(value) !== "") row[k] = String(value).trim();
};
/** Data do painel em segundos: "2027-01-30", "30/01/2027 23:59" ou número. */
export function deadpoolExpiry(v) {
  const t = String(v ?? "").trim(); if (/^\d{10}$/.test(t)) return Number(t);
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d:\d\d))?/.exec(t); const b = !m && /^(\d\d)\/(\d\d)\/(\d{4})(?:\s+(\d\d:\d\d))?/.exec(t);
  const [y, mo, d, h] = m ? m.slice(1) : b ? [b[3], b[2], b[1], b[4]] : [];
  const ms = y ? Date.parse(`${y}-${mo}-${d}T${h || "23:59"}:${h ? "00" : "59"}-03:00`) : NaN;
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}
/** Dados de um cliente no trecho: campos do formulário, data-* e o JSON que os botões carregam. */
function rowOf(html) {
  const row = {};
  for (const { tag, attrs } of tagsOf(html)) {
    if (tag === "input" && attrs.name) put(row, attrs.name, attrs.value);
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith("data-")) put(row, k, v);
      const a = v.indexOf("{"); const z = v.lastIndexOf("}");
      if ((k.startsWith("data-") || k.startsWith("on")) && a >= 0 && z > a) { try { for (const [x, y] of Object.entries(JSON.parse(v.slice(a, z + 1)))) put(row, x, y); } catch { /* não é JSON */ } }
    }
  }
  return row;
}
// O que a tabela mostra em texto, para o que os botões não carregam. Só colunas de nome claro; "Criado em" não serve de vencimento.
const COLUMN = [["until", /venc|expira|validade/i, /\d{4}-\d\d-\d\d(?:[ T]\d\d:\d\d)?|\d\d\/\d\d\/\d{4}(?:\s+\d\d:\d\d)?/], ["username", /^(usu[áa]rio|login|username)$/i, /^\S+$/], ["password", /^(senha|password)$/i, /^\S+$/]];
const textOf = (h) => decode(h.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
const cellsOf = (h, tag) => [...h.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "gi"))].map((m) => textOf(m[1]));

/** Clientes da página. Linha que não dá para ler inteira derruba a leitura: melhor avisar do que agir com dado pela metade. */
export function readClients(page) {
  const html = clean(page); const out = new Map();
  const tables = [...html.matchAll(/<table\b[\s\S]*?<\/table>/gi)].map((m) => m[0]); let total = 0;
  for (const table of tables) {
  const heads = cellsOf(table, "th");
  const rows = [...table.matchAll(/<tr\b[\s\S]*?<\/tr>/gi)].map((m) => m[0]).filter((r) => (r.match(/<td\b/gi) || []).length > 1);
  for (const r of rows) {
    const c = rowOf(r); const cells = cellsOf(r, "td");
    if (cells.length === heads.length) for (const [k, title, shape] of COLUMN) { const i = heads.findIndex((h) => title.test(h)); const m = i >= 0 && !c[k] && shape.exec(cells[i]); if (m) c[k] = m[0]; }
    if (!c.id || !c.username) throw layout();
    out.set(c.id, c);
  }
  total += rows.length;
  }
  if (!total && /value=["']?toggle_status/i.test(html)) throw layout(); // há clientes, mas não numa tabela
  return [...out.values()];
}
const ACTIVE = /^(1|true|active|ativo)$/i; const BLOCKED = /^(0|false|inactive|inativo|blocked|bloqueado|disabled|suspended|suspenso)$/i;
const view = (c) => ({ id: c.id, name: c.name || "", username: c.username, password: c.password || "", phone: "", until: deadpoolExpiry(c.until), trial: false, package: c.package || "",
  packageId: c.serverId && c.packageId ? `${c.serverId}:${c.packageId}` : "", serverId: c.serverId || "", screens: Number(c.screens) || 0, online: 0, blocked: BLOCKED.test(c.status || ""), price: 0, notes: "" });

/* ---------- sessão ---------- */
const sessions = new Map(); // chave do acesso -> { jar, until }; só na memória deste processo
const keepMs = () => { const m = Number(process.env.PANEL_SESSION_MINUTES || (process.env.NODE_ENV === "test" ? 0 : 30)); return m > 0 ? Math.min(m, 240) * 60_000 : 0; };
const keyOf = (cfg) => createHash("sha256").update(JSON.stringify([origin(cfg), cfg.userId, cfg.apiKey])).digest("hex");
const isLogin = (r) => (r.status >= 300 && r.status < 400 ? /^(index|login)?(\.php)?$/i.test(new URL(r.headers.location || "/", "http://x/").pathname.slice(1))
  : !/name=["']?csrf\b/i.test(r.text) && /<input[^>]+name=["']?username\b/i.test(r.text) && /<input[^>]+name=["']?tema\b/i.test(r.text));

async function call(cfg, jar, path, body = null) {
  const r = await request({ method: body ? "POST" : "GET", url: `${origin(cfg)}/${path}`, maxBody: 12 * 1024 * 1024,
    headers: { ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}), ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, body: body ? form(body) : null }, 0);
  for (const c of r.headers["set-cookie"] || []) { const [pair] = c.split(";"); const i = pair.indexOf("="); if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim()); }
  if (r.headers["cf-mitigated"] || [403, 429, 503].includes(r.status)) throw strange(`O painel bloqueou o servidor DeltaTV (HTTP ${r.status}). Peça ao dono do painel para liberar o IP.`);
  if (r.status >= 400) throw strange(`O painel não respondeu como esperado (HTTP ${r.status}).`);
  return r;
}
async function login(cfg) {
  const jar = new Map(); const home = await call(cfg, jar, "");
  if (!isLogin(home)) throw new AppError(422, "PANEL_INCOMPATIBLE", "Este endereço não abriu a tela de entrada do painel Deadpool. Confira o endereço.");
  const r = await call(cfg, jar, "index.php", { tema: inputOf(home.text, "tema") || "", username: cfg.userId, password: cfg.apiKey });
  if (!/dashboard\.php/i.test(r.headers.location || "")) throw new AppError(422, "RENEW_LOGIN", "O painel não aceitou o usuário e a senha. Confira e digite de novo.");
  return jar;
}
export const deadpoolEndSession = async (cfg) => { sessions.delete(keyOf(cfg)); };

/** Executa com uma sessão. `s.get` entra de novo uma vez se a sessão caiu; `s.post` nunca repete, porque pode gastar crédito. */
async function withSession(cfg, fn) {
  const key = keyOf(cfg); const ms = keepMs(); let e = sessions.get(key);
  if (e && e.until <= Date.now()) { sessions.delete(key); e = null; }
  if (!e) { e = { ready: login(cfg), until: Date.now() + ms }; if (ms) sessions.set(key, e); }
  let jar; try { jar = await e.ready; } catch (err) { if (sessions.get(key) === e) sessions.delete(key); throw err; }
  return fn({
    async get(path) {
      let r = await call(cfg, jar, path);
      if (isLogin(r)) { const fresh = { ready: login(cfg), until: Date.now() + ms }; if (ms) sessions.set(key, fresh); try { jar = await fresh.ready; } catch (err) { sessions.delete(key); throw err; } r = await call(cfg, jar, path); }
      if (r.status !== 200 || isLogin(r)) throw strange("O painel não abriu a página pedida.");
      return r.text;
    },
    /** Teste rápido. Uma vez só: cada chamada cria um teste. */
    async trial(planId) {
      const r = await call(cfg, jar, "dashboard.php", { action: "quick_test", plan_id: planId });
      if (isLogin(r)) { sessions.delete(key); throw strange("A sessão do painel caiu e o teste não foi criado. Tente de novo."); }
      return r.text;
    },
    /** `page` é a clients.php recém-lida: o csrf vem dela. A resposta perdida não é erro aqui: quem chama confere na lista. */
    async post(page, action, fields) {
      const own = formOf(page, action); const csrf = inputOf(own, "csrf") || inputOf(page, "csrf");
      if (!csrf) throw layout();
      const r = await call(cfg, jar, "clients.php", { __list_context: inputOf(own, "__list_context") ?? inputOf(page, "__list_context") ?? "", csrf, action, ...fields, __list_scroll: "0" }).catch(() => null);
      if (r && isLogin(r)) { sessions.delete(key); throw new AppError(502, "PANEL_REFUSED", "A sessão do painel caiu e nada foi gravado. Tente de novo."); }
    },
  });
}

/* ---------- operações ---------- */
const CLIENTS = "clients.php";
/** Pacotes de todos os servidores que o cadastro oferece. O id junta servidor e pacote, porque o painel pede os dois. */
async function packsOf(s, page) {
  const servers = optionsOf(formOf(page, "create") || page, "server_id").filter((o) => /^\d+$/.test(o.value)); const packs = [];
  for (const v of servers) {
    let j = null; try { j = JSON.parse(await s.get(`${CLIENTS}?action=get_server_packages&server_id=${v.value}`)); } catch (e) { if (e instanceof AppError) throw e; }
    if (j?.status !== "success" || !Array.isArray(j.packages)) throw strange("O painel não informou os pacotes.");
    for (const p of j.packages) if (p?.id != null) packs.push({ id: `${v.value}:${p.id}`, name: servers.length > 1 ? `${p.name} · ${v.text}` : String(p.name), raw: String(p.name), serverId: v.value });
  }
  return packs;
}
const shown = (packs) => packs.map(({ raw: _r, ...p }) => p);
const pickPack = (packs, id) => { const p = packs.find((x) => x.id === id); if (!p) throw new AppError(422, "PANEL_BAD_PACKAGE", "Escolha um pacote da lista."); return p; };
const own = (rows, id, username) => {
  const c = rows.find((x) => x.id === String(id) && x.username === username);
  if (!c) throw new AppError(404, "PANEL_CLIENT_NOT_FOUND", "Não achei este cliente na lista do painel. Atualize a lista.");
  return c;
};
/** Lê a lista de novo até `done(rows)` devolver algo. */
async function prove(s, done, waits = [0, 2_000]) {
  for (const w of waits) { if (w) await sleep(w); const v = await s.get(CLIENTS).then((p) => done(readClients(p)), () => null); if (v) return v; }
  return null;
}

/** Confere o login e, se a tela for reconhecida, conta os clientes. Não muda nada. */
export const deadpoolCheck = (cfg) => withSession(cfg, async (s) => {
  const page = await s.get(CLIENTS); let clients = null;
  try { clients = readClients(page).length; } catch { /* o acesso está certo; a lista avisa quando for aberta */ }
  return { ok: true, clients };
});
export const deadpoolClients = (cfg) => withSession(cfg, async (s) => {
  const page = await s.get(CLIENTS); const clients = readClients(page).map(view);
  const packs = await packsOf(s, page).catch(() => []); // complemento: sem ele a lista abre, só não troca o pacote
  return { account: null, options: { packs: shown(packs) }, clients, trash: null };
});
export const deadpoolPackages = (cfg) => withSession(cfg, async (s) => ({ period: "months", packages: shown(await packsOf(s, await s.get(CLIENTS))) }));

/** Cria uma vez só. O painel gera o usuário e a senha: o cliente novo é achado comparando a lista de antes com a de depois. */
export const deadpoolCreate = (cfg, { name, packageName, connections = 1, months = 1, waits }) => withSession(cfg, async (s) => {
  const page = await s.get(CLIENTS); const before = new Set(readClients(page).map((c) => c.id));
  const pack = pickPack(await packsOf(s, page), packageName);
  const f = formOf(page, "create"); const modes = optionsOf(f, "config_mode");
  const radios = tagsOf(f).filter((t) => t.tag === "input" && t.attrs.name === "config_mode");
  const mode = (modes.find((o) => o.selected) || modes[0])?.value || (radios.find((t) => "checked" in t.attrs) || (radios.length === 1 ? radios[0] : null))?.attrs.value;
  if (!mode) throw layout();
  const until = addMonthsSec(Math.floor(Date.now() / 1000), months);
  await s.post(page, "create", { name, max_connections: connections, server_id: pack.serverId, config_mode: mode, p2p_code: "", package_id: pack.id.split(":")[1],
    expiry_date: new Date((until - 3 * 3600) * 1000).toISOString().slice(0, 10), package_name: pack.raw });
  const made = await prove(s, (rows) => { const n = rows.filter((c) => !before.has(c.id) && c.name === name); return n.length === 1 && n[0].password ? n[0] : null; }, waits);
  if (!made) throw new AppError(502, "PANEL_CREATE_UNCONFIRMED", `O painel não confirmou o cadastro. Antes de tentar de novo, procure “${name}” no painel, para não criar duas vezes.`);
  return { username: made.username, password: made.password, until: deadpoolExpiry(made.until) || until };
});

/* ---------- teste (botão "Gerar teste", leitura do QR e bot do WhatsApp) ---------- */
/** Testes que a tela inicial oferece: [{ id, name }]. Lista vazia = não reconheci os botões, e a revenda digita o número. */
export function readPlans(page) {
  const html = clean(page); const out = new Map(); const add = (id, name) => { if (/^\d+$/.test(id || "") && !out.has(id)) out.set(id, (name || "").slice(0, 60) || `Teste ${id}`); };
  for (const o of optionsOf(html, "plan_id")) add(o.value, o.text);
  for (const m of html.matchAll(/(<(button|a|div|li)\b(?:"[^"]*"|'[^']*'|[^'">])*>)([\s\S]*?)<\/\2>/gi)) {
    const a = tagsOf(m[1])[0]?.attrs || {};
    add(a["data-plan-id"] || a["data-plan"] || /\b\w*(?:test|plan)\w*\(\s*['"]?(\d+)/i.exec(a.onclick || "")?.[1], textOf(m[3]));
  }
  return [...out].map(([id, name]) => ({ id, name }));
}
/** Testes do deadpool.sbs, informados pela revenda: valem quando os botões da tela não são reconhecidos. Outro endereço pode numerar diferente. */
const KNOWN_PLANS = [{ id: "6", name: "Teste 2 horas sem adultos" }, { id: "5", name: "Teste 2 horas com adultos" }];
export const plansOr = (cfg, read) => (read.length || origin(cfg) !== DEADPOOL_URL ? read : KNOWN_PLANS);
export const deadpoolPlans = (cfg) => withSession(cfg, async (s) => plansOr(cfg, readPlans(await s.get("dashboard.php"))));
/** Cria o teste e devolve { username, password, until, raw }. A duração é a do teste escolhido no painel. */
export const deadpoolTrial = (cfg, planId) => withSession(cfg, async (s) => {
  await s.get("dashboard.php"); // garante a sessão antes: a chamada que cria não é repetida
  const text = await s.trial(planId); let j = null; try { j = JSON.parse(text); } catch { /* página */ }
  const d = j?.details;
  if (j?.status !== "success") throw new AppError(502, "TRIAL_PANEL_REFUSED", `O painel recusou o teste.${j && panelSays(text) ? ` Ele disse: “${panelSays(text)}”` : ""}`);
  if (!d?.username || !d.password) throw new AppError(502, "TRIAL_NO_CREDENTIALS", "O painel respondeu, mas não mandou o usuário e a senha do teste. Confira no painel se ele foi criado.");
  const until = deadpoolExpiry(d.expires); const left = (until || 0) - Date.now() / 1000;
  return { username: String(d.username), password: String(d.password), until: left > 300 && left < 31 * 86_400 ? until : null, raw: text };
});

/** O painel grava a ficha inteira: o que a revenda não mudou vai como está agora. Sem a ficha completa, nada é enviado. */
export const deadpoolUpdate = (cfg, { id, username, patch, waits }) => withSession(cfg, async (s) => {
  const page = await s.get(CLIENTS); const c = own(readClients(page), id, username);
  if (["name", "password", "screens", "status", "packageId", "package"].some((k) => !c[k])) throw strange("O painel não mostrou a ficha completa do cliente. Edite no painel.");
  let pack = null;
  if (patch.packageName !== undefined) {
    pack = pickPack(await packsOf(s, page), patch.packageName);
    if (pack.serverId !== c.serverId) throw new AppError(422, "PANEL_BAD_PACKAGE", "Escolha um pacote do mesmo servidor do cliente.");
  }
  const want = { name: patch.name ?? c.name, screens: String(patch.connections ?? c.screens), packageId: pack ? pack.id.split(":")[1] : c.packageId };
  await s.post(page, "update", { id: c.id, name: want.name, username: c.username, password: c.password, max_connections: want.screens, status: c.status, package_id: want.packageId, package_name: pack ? pack.raw : c.package });
  const now = await prove(s, (rows) => rows.find((x) => x.id === c.id && Object.keys(want).every((k) => x[k] === want[k])), waits);
  if (!now) throw new AppError(502, "PANEL_UPDATE_UNCONFIRMED", "O painel não confirmou a edição. Atualize a lista e confira antes de tentar de novo.");
  return { until: deadpoolExpiry(now.until) };
});

export const deadpoolBlock = (cfg, { id, username, on, waits }) => withSession(cfg, async (s) => {
  const page = await s.get(CLIENTS); const c = own(readClients(page), id, username); const want = on ? BLOCKED : ACTIVE;
  if (!ACTIVE.test(c.status || "") && !BLOCKED.test(c.status || "")) throw strange("O painel não informou a situação do cliente. Bloqueie ou libere por lá.");
  if (want.test(c.status)) return { ok: true }; // já está como pedido: a chamada inverteria
  await s.post(page, "toggle_status", { id: c.id });
  if (!(await prove(s, (rows) => rows.find((x) => x.id === c.id && want.test(x.status || "")), waits))) throw new AppError(502, "PANEL_UPDATE_UNCONFIRMED", "O painel não confirmou. Atualize a lista e confira antes de tentar de novo.");
  return { ok: true };
});
export const deadpoolAccess = (cfg, { id, username }) => withSession(cfg, async (s) => {
  const c = own(readClients(await s.get(CLIENTS)), id, username);
  if (!c.password) throw strange("O painel não mostrou a senha deste cliente.");
  return { username: c.username, password: c.password, dns: null };
});

/* ---------- renovação ---------- */
const HALF_DAY = 43_200;
const brDate = (sec) => new Date((sec - 3 * 3600) * 1000).toISOString().slice(0, 10);
const byUser = (rows, username) => {
  const c = rows.find((x) => x.username === String(username));
  if (!c) throw new AppError(404, "PANEL_CLIENT_NOT_FOUND", `Não achei o usuário ${username} na lista do painel.`);
  return c;
};
/** Como a tela renova por data: o único modo que existe, ou o que fala em data. Na dúvida, null: outro modo poderia somar um período por conta própria. */
function renewMode(page) {
  const f = formOf(page, "renew"); const tags = tagsOf(f).filter((t) => t.attrs.name === "renew_mode" && t.tag !== "select");
  const modes = [...optionsOf(f, "renew_mode"), ...tags.map((t) => ({ value: t.attrs.value || "", text: "" }))].filter((o) => o.value);
  if (modes.length === 1) return modes[0].value;
  const dated = modes.filter((o) => /\b(date|data)\b|manual|custom|personaliz|expiry/i.test(`${o.value.replace(/_/g, " ")} ${o.text}`));
  return dated.length === 1 ? dated[0].value : null;
}
/** Só consulta: mostra o cliente como está no painel. */
export const deadpoolLookup = (cfg, username) => withSession(cfg, async (s) => ({ until: deadpoolExpiry(byUser(readClients(await s.get(CLIENTS)), username).until) }));

/**
 * Renova e devolve { status: renewed|failed|manual, until?, reason?, already? }. Uma chamada só; a prova é a data na lista lida de novo.
 * Sem saber o vencimento atual nada é enviado: a data nova poderia encurtar o que o cliente já tem.
 */
export async function deadpoolRenew(cfg, { username, months, paidUntil = 0, retry = false, waits = [0, 2_000] }) {
  let sent = false;
  try {
    return await withSession(cfg, async (s) => {
      const page = await s.get(CLIENTS); const c = byUser(readClients(page), username);
      const had = deadpoolExpiry(c.until); const now = Math.floor(Date.now() / 1000);
      if (!had) return { status: "manual", reason: "O painel não mostrou o vencimento atual deste cliente. Renove no painel." };
      if (retry && paidUntil && had >= paidUntil - 3 * HALF_DAY) return { status: "renewed", until: had, already: true };
      const mode = renewMode(page);
      if (!mode) return { status: "manual", reason: "Não reconheci a tela de renovação do painel. Nada foi enviado: renove no painel." };
      const target = Math.max(paidUntil, addMonthsSec(Math.max(had, now), months)); const day = brDate(target);
      sent = true;
      try { await s.post(page, "renew", { client_id: c.id, renew_mode: mode, expiry_date: day }); } catch (e) { sent = false; throw e; } // só lança quando nada foi gravado
      let seen = had;
      const at = await prove(s, (rows) => { seen = deadpoolExpiry(rows.find((x) => x.id === c.id)?.until) || seen; return brDate(seen) === day ? seen : null; }, waits);
      if (at) return { status: "renewed", until: at };
      return { status: "manual", reason: seen === had ? "O painel não confirmou a renovação: o vencimento não mudou. Confira no painel antes de tentar de novo."
        : `O vencimento no painel ficou em ${brDate(seen).split("-").reverse().join("/")}, diferente do esperado (${day.split("-").reverse().join("/")}). Confira no painel.` };
    });
  } catch (e) {
    const reason = e instanceof AppError ? e.message : "Não foi possível falar com o painel.";
    return sent ? { status: "manual", reason: `${reason} Confira no painel antes de tentar de novo.` } : { status: "failed", reason };
  }
}
