/*
 * Sigma pela "API de Revenda" oficial (Reseller API v1, OpenAPI em <painel>/api/reseller-api/v1/openapi.json).
 *
 *   - acesso: endereço do painel + token que a própria revenda cria em Integrações → API de Revenda (permissões por token);
 *   - renovar soma um pacote ao cliente e gasta crédito. Sem `package_id`, o Sigma renova no pacote atual;
 *   - o limite é de 120 pedidos por minuto por conta. Só o 429 (pedido nem começou) é repetido, no tempo que o Sigma manda esperar.
 *     Pedido que muda algo e fica sem resposta NUNCA é repetido: lemos o cliente de novo para saber o que aconteceu.
 *
 * O valor do plano (plan_price) não diz na documentação se vem em reais ou em centavos: não é usado, para não cobrar errado.
 */
import crypto from "node:crypto";
import { AppError } from "../../shared/errors.js";
import { byPanelApi, bySigmaLogin, sleep, lineGone } from "./panel-renew.util.js";
import { panelApi } from "./panel-api.js";
import { sigmaPanel } from "./panel-sigma-login.js";
import { mask, request } from "./trial-generator.service.js";

const HALF_DAY = 43_200;
const now = () => Math.floor(Date.now() / 1000);
const PAGE = 100; const MAX_PAGES = 200;
const test = () => process.env.NODE_ENV === "test";
const seconds = (v) => { const t = v ? Date.parse(v) : NaN; return Number.isFinite(t) ? Math.floor(t / 1000) : null; };
const brDay = (sec) => new Date(sec * 1000).toLocaleDateString("pt-BR", { timeZone: "America/Fortaleza" });

const withDdi = (phone) => { const d = String(phone || "").replace(/\D/g, ""); return d ? (d.length <= 11 ? `55${d}` : d) : null; };

/** O que cada permissão libera, com o nome que aparece no Sigma. */
const FORBIDDEN = {
  ip_not_allowed: () => "o token só aceita outro IP. No Sigma, edite o token e libere o IP da VPS do DeltaTV, ou deixe sem restrição de IP",
  insufficient_scope: (scope) => `falta a permissão “${scope}” no token. No Sigma, edite o token em Integrações → API de Revenda e marque essa permissão`,
  permission_denied: () => "a sua conta não tem permissão para isso. Peça ao dono do painel para liberar",
  panel_expired: () => "a assinatura do painel Sigma está vencida. Fale com o dono do painel",
};
const refusal = (r, what, scope) => {
  if (r.own && r.status === 401) return new AppError(422, "RENEW_LOGIN", r.error === "login" ? "O painel recusou o usuário ou a senha. Confira em Painéis → Editar painel." : r.error === "token" ? "O DeltaTV não conseguiu se identificar na API deste painel. Não é a sua senha. Avise o suporte do DeltaTV." : "O painel não aceitou o acesso. Confira o endereço, o usuário e a senha em Painéis → Editar painel.");
  if (r.own && r.error === "ip_not_allowed") return new AppError(422, "PANEL_FORBIDDEN", `A API deste painel não aceitou ${what} vindo do DeltaTV. Não é a sua senha. Avise o suporte do DeltaTV.`);
  if (r.status === 401) return new AppError(422, "RENEW_LOGIN", "O Sigma não aceitou o token. Crie um token novo em Integrações → API de Revenda e cole aqui.");
  if (r.status === 403 && FORBIDDEN[r.error]) return new AppError(422, "PANEL_FORBIDDEN", `O Sigma recusou ${what}: ${FORBIDDEN[r.error](scope)}.`);
  if (r.status === 429) return new AppError(503, "PANEL_BUSY", "O Sigma pediu para esperar: foram muitos pedidos em pouco tempo. Tente de novo em 1 minuto.");
  if (r.status === 402) return new AppError(502, "PANEL_REFUSED", `O Sigma recusou ${what}: ${r.said || "sem crédito suficiente, ou a API de Revenda da sua conta não está ativa"}.`);
  return new AppError(502, "PANEL_REFUSED", `O Sigma recusou ${what} (HTTP ${r.status})${r.said ? `: ${r.said.replace(/\.$/, "")}` : ""}.`);
};

async function api(cfg, method, path, { query = {}, body = null, key = "" } = {}) {
  if (byPanelApi(cfg)) return panelApi(cfg, method, path, { query, body, key });
  if (bySigmaLogin(cfg)) return sigmaPanel(cfg, method, path, { query, body });
  const u = new URL(`${new URL(cfg.url).origin}/api/reseller-api/v1${path}`);
  for (const [k, v] of Object.entries(query)) u.searchParams.set(k, String(v));
  for (let turn = 0; ; turn += 1) {
    const res = await request({ method, url: u.href, maxBody: 12 * 1024 * 1024, headers: { accept: "application/json", authorization: `Bearer ${cfg.apiKey.replace(/^Bearer\s+/i, "")}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : null }, 0);
    const wait = Number(res.headers?.["retry-after"]);
    if (res.status === 429 && turn < 2 && !(wait > 20)) { await sleep(test() ? 5 : (wait > 0 ? wait : 3) * 1000 + Math.random() * 400); continue; }
    let j = null; try { j = JSON.parse(res.text); } catch { /* página */ }
    if (!j || typeof j !== "object") {
      if (res.status === 429 || res.status === 401) return { ok: false, status: res.status, said: "", error: "" };
      throw new AppError(502, "RENEW_PANEL_ANSWER", `O Sigma não respondeu como API (HTTP ${res.status}). Confira se o endereço é o mesmo que você usa para entrar no painel.`);
    }
    const said = Object.values(j.errors || {}).flat()[0] || j.message || "";
    return { ok: res.status >= 200 && res.status < 300, status: res.status, data: j.data, meta: j.meta || j.pagination || null, error: String(j.error || ""), said: mask(String(said), [cfg.apiKey]).slice(0, 200) };
  }
}
/** Leitura que precisa dar certo. */
async function get(cfg, path, what, scope, query) { const r = await api(cfg, "GET", path, { query }); if (!r.ok) throw refusal(r, what, scope); return r; }
async function all(cfg, path, what, scope) {
  const first = await get(cfg, path, what, scope, { page: 1, per_page: PAGE });
  if (byPanelApi(cfg) && Number(first.meta?.last_page) > MAX_PAGES) throw new AppError(502, "RENEW_PANEL_ANSWER", `A API do painel dividiu ${what.replace("a consulta de ", "")} em ${first.meta.last_page} páginas, e a lista viria cortada. Avise o suporte do DeltaTV.`);
  const last = Math.min(Number(first.meta?.last_page) || 1, MAX_PAGES); const pages = [first.data || []];
  for (let p = 2; p <= last; p += 4) pages.push(...(await Promise.all(Array.from({ length: Math.min(4, last - p + 1) }, (_, i) => get(cfg, path, what, scope, { page: p + i, per_page: PAGE })))).map((r) => r.data || []));
  if (byPanelApi(cfg) && pages.length > 1) { const one = new Set(pages[0].map((x) => String(x.id))); if (pages.slice(1).some((p) => p.length && p.every((x) => one.has(String(x.id))))) throw new AppError(502, "RENEW_PANEL_ANSWER", "A API do painel repetiu a mesma página. A lista viria incompleta."); }
  return [...new Map(pages.flat().filter((x) => x?.id).map((x) => [String(x.id), x])).values()]; // cliente novo no meio da leitura não aparece duas vezes
}

/* ---------- pacotes ---------- */
function monthsOf({ duration, duration_in: unit }) {
  const n = Number(duration); const u = String(unit || "").toLowerCase();
  if (!(n > 0)) return null;
  if (/^(month|m[eê]s)/.test(u)) return n;
  if (/^(year|ano)/.test(u)) return n * 12;
  if (/^(day|dia)/.test(u)) return n % 365 === 0 ? (n / 365) * 12 : n % 30 === 0 ? n / 30 : null;
  return null;
}
const known = new Map();
const packKey = (cfg) => crypto.createHash("sha256").update(byPanelApi(cfg) ? JSON.stringify([cfg.panelName, cfg.panelUrl, cfg.userId, cfg.secret]) : `${cfg.url}|${cfg.userId || ""}|${cfg.apiKey}`).digest("hex");
/** O teste de integração lê os pacotes de novo, sem usar o que está guardado. */
export const sigmaForget = (cfg) => known.delete(packKey(cfg));
/** Pacotes da conta, por 5 minutos. */
async function packages(cfg) {
  const key = packKey(cfg);
  const hit = known.get(key); if (hit && hit.at > Date.now() - 300_000) return hit.list;
  const list = (await all(cfg, "/packages", "a consulta de pacotes", "packages.read")).map((p) => ({ id: String(p.id), serverId: String(p.server_id ?? ""), server: String(p.server || ""), name: String(p.name || p.id), months: monthsOf(p), hours: /^hour|^hora/i.test(p.duration_in || "") ? Number(p.duration) || 1 : 1,
    credits: Number(p.credits) || 0, free: p.credits != null && Number(p.credits) === 0, screens: Number(p.connections) || 1, trial: p.is_trial === "YES", adult: !!p.is_adult, active: !/^(inactive|disabled|inativo)$/i.test(String(p.status || "")) }));
  if (known.size > 500) known.clear();
  known.set(key, { at: Date.now(), list }); return list;
}
const label = (p, many) => (many && p.server ? `${p.name} (${p.server})` : p.name);
const manyServers = (list) => new Set(list.map((p) => p.serverId)).size > 1;
export async function sigmaPackages(cfg) {
  const list = (await packages(cfg)).filter((p) => p.active && !p.trial && p.months); const many = manyServers(list);
  return { period: "package", screens: true, packages: list.map((p) => ({ id: p.id, name: label(p, many), months: p.months, credits: p.credits, screens: p.screens, serverId: p.serverId })).sort((a, b) => a.name.localeCompare(b.name) || a.months - b.months) };
}

/**
 * Pacote para renovar `months` meses: o escolhido na tela; o atual, se já é desse período (null = não manda pacote);
 * o configurado no painel; ou o único do mesmo servidor com o período, o tipo (com ou sem adulto) e as telas do cliente.
 */
export function sigmaPick(list, c, { months, packageId = "", configured = "" }) {
  const here = list.filter((p) => p.serverId === String(c.server_id ?? "") && !p.trial && p.active);
  if (packageId) return here.some((p) => p.id === packageId) ? { id: packageId } : { error: "o pacote escolhido não existe no servidor deste cliente" };
  const current = list.find((p) => p.id === String(c.package_id ?? ""));
  if (current && !current.trial && current.months === months) return { id: null };
  if (configured && here.some((p) => p.id === configured)) return { id: configured };
  let fit = here.filter((p) => p.months === months);
  for (const rule of [(p) => !current || p.adult === current.adult, (p) => p.screens === Number(c.connections)]) { const some = fit.filter(rule); if (some.length) fit = some; }
  const period = months === 1 ? "1 mês" : `${months} meses`;
  return fit.length === 1 ? { id: fit[0].id } : { error: fit.length ? `há ${fit.length} pacotes de ${period} para este cliente. Escolha qual usar em Painéis → Editar painel` : `não há pacote de ${period} no servidor deste cliente` };
}

/* ---------- clientes ---------- */
const view = (c) => ({ id: String(c.id), username: String(c.username ?? ""), password: String(c.password ?? ""), name: String(c.name ?? ""), phone: String(c.whatsapp ?? ""), until: seconds(c.expires_at), trial: c.is_trial === "YES", price: 0,
  package: String(c.package ?? ""), packageId: String(c.package_id ?? ""), server: String(c.server ?? ""), serverId: String(c.server_id ?? ""), screens: Number(c.connections) || 0, online: null, notes: String(c.note ?? ""), blocked: c.status === "INACTIVE" });

/** Conta da revenda no Sigma. */
function accountOf(me) {
  if (me && "due" in me) return { credits: me.creditsBalance != null && Number.isFinite(Number(me.creditsBalance)) ? Number(me.creditsBalance) : null, dueDate: me.due || null }; // pela API do DeltaTV
  const m = me?.membership || {}; const on = m.membership_active === "YES"; const due = [m.membership_expiry_at, m.membership_expiry_date].find((v) => /^\d{4}-\d\d-\d\d/.test(v || "")) || null;
  const plug = (me?.integrationStatus || []).find((x) => /^reseller_?api$/i.test(x?.key || ""));
  return { credits: Number.isFinite(Number(me?.creditsBalance)) && me?.creditsBalance != null ? Number(me.creditsBalance) : null, member: on, dueDate: on && due ? (due.includes("T") ? due : due.slice(0, 10)) : null,
    dueCents: on && Number(m.membership_total) > 0 ? Number(m.membership_total) : null, late: on && Number(m.membership_expiry_date_days) < 0,
    apiUntil: plug?.expiresAt || null, apiOff: !!plug && /^(inactive|past_due|canceled)$/.test(plug.status || "") };
}
export async function sigmaClients(cfg) {
  const [rows, me, packs] = await Promise.all([all(cfg, "/customers", "a consulta de clientes", "customers.read"), api(cfg, "GET", "/me").catch(() => null), packages(cfg).catch(() => [])]);
  const usable = packs.filter((p) => p.active && !p.trial);
  return { clients: rows.filter((c) => !c.deleted_at).map(view), account: me?.ok ? accountOf(me.data) : null, trash: null,
    options: { packages: [], packs: usable.map(({ id, name, serverId, months, credits }) => ({ id, name, serverId, months, credits })), servers: new Set(rows.map((c) => c.server_id).filter(Boolean)).size } };
}
export async function sigmaCheck(cfg) {
  const [some, me] = [await get(cfg, "/customers", "a consulta de clientes", "customers.read", { page: 1, per_page: 1 }), await api(cfg, "GET", "/me").catch(() => null)];
  await get(cfg, "/packages", "a consulta de pacotes", "packages.read", { page: 1, per_page: 1 }); // sem isto não dá para renovar
  return { ok: true, clients: Number(some.meta?.total) || (some.data || []).length, ...(me?.ok ? accountOf(me.data) : { credits: null }), ...(byPanelApi(cfg) && me?.ok ? { actions: me.data.actions } : {}) };
}

async function byUsername(cfg, username) {
  const r = await api(cfg, "GET", `/customers/by-username/${encodeURIComponent(username)}`);
  if (r.status === 404) throw new AppError(404, "RENEW_LINE_NOT_FOUND", `O Sigma não encontrou o usuário ${username} na sua conta.`);
  if (r.status === 409) throw new AppError(409, "PANEL_DUPLICATE_USERNAME", `Há mais de um cliente com o usuário ${username} no Sigma. Renove direto no painel.`);
  if (!r.ok || !r.data?.id) throw refusal(r, "a consulta do cliente", "customers.read");
  return r.data;
}
const read = async (cfg, id) => { const r = await api(cfg, "GET", `/customers/${encodeURIComponent(id)}`); return r.ok ? r.data : null; };
/** O cliente da tela tem de ser o mesmo do painel agora: id e usuário. */
async function exact(cfg, { id, username }) {
  const r = await api(cfg, "GET", `/customers/${encodeURIComponent(id)}`);
  if (r.status === 404 || (r.ok && (r.data?.deleted_at || (username !== undefined && String(r.data?.username) !== username)))) throw new AppError(404, "PANEL_CLIENT_NOT_FOUND", "Este cliente não está mais na lista do painel. Atualize a lista.");
  if (!r.ok) throw refusal(r, "a consulta do cliente", "customers.read");
  return r.data;
}
export const sigmaClient = async (cfg, id) => view(await exact(cfg, { id }));
const dnsOfUrl = (url) => { try { const u = new URL(url); return u.searchParams.get("username") || /\/get\.php$/.test(u.pathname) ? u.origin : null; } catch { return null; } };
export async function sigmaAccess(cfg, ref) {
  const c = await exact(cfg, ref);
  if (!c.password) throw new AppError(502, "PANEL_NO_PASSWORD", "O Sigma não informou a senha deste cliente. Veja direto no painel.");
  return { username: String(c.username), password: String(c.password), dns: dnsOfUrl(c.m3u_url) };
}

/* ---------- renovar ---------- */
async function plan(cfg, c, opts) { return sigmaPick(await packages(cfg), c, opts); }
export async function sigmaLookup(cfg, { username, months }) {
  const c = await byUsername(cfg, username); const list = await packages(cfg);
  const pick = sigmaPick(list, c, { months, configured: cfg.packages?.[months] });
  if (pick.error) throw new AppError(422, "RENEW_NO_PACKAGE", `Não dá para renovar sozinho: ${pick.error}.`);
  const p = list.find((x) => x.id === (pick.id || String(c.package_id)));
  return { until: seconds(c.expires_at), trial: c.is_trial === "YES", plan: `Pacote: ${p?.name || c.package || "o atual"}${p?.server ? ` (${p.server})` : ""} · ${c.connections} tela(s)` };
}
/** Mesmo formato dos outros painéis: { status, until?, reason?, already? }. */
export async function sigmaRenew(cfg, { username, months, paidUntil = 0, retry = false, packageId = "", key = "", waits = null }) {
  let sent = false;
  try {
    const c = await byUsername(cfg, username); const before = seconds(c.expires_at);
    if (retry && before && paidUntil && before >= paidUntil - 3 * HALF_DAY) return { status: "renewed", until: before, already: true };
    if (!before) return { status: "manual", reason: "Este cliente não tem vencimento no Sigma. Confira no painel." };
    const pick = await plan(cfg, c, { months, packageId, configured: cfg.packages?.[months] });
    if (pick.error) return { status: "manual", reason: `Não renovei no Sigma: ${pick.error}.` };
    const from = Math.max(before, now()); const start = c.is_trial === "YES" ? now() : from; /* teste vira cliente a partir de hoje */ let short = 0; // `short`: andou, mas menos do que foi pago
    const moved = (x) => { const u = seconds(x?.expires_at); if (!u || u < from + HALF_DAY) return null; if (byPanelApi(cfg) && u < start + (months * 28 - 3) * 2 * HALF_DAY) { short = u; return null; } return u; };
    let r = null;
    sent = true;
    try { r = await api(cfg, "POST", `/customers/${encodeURIComponent(c.id)}/renew`, { body: bySigmaLogin(cfg) || byPanelApi(cfg) ? { package_id: pick.id || c.package_id, connections: c.connections, ...(byPanelApi(cfg) ? { months, username } : {}) } : pick.id ? { package_id: pick.id } : {}, key }); } catch { /* sem resposta: o cliente relido diz se renovou */ }
    if (r && !r.ok && r.status < 500) return { status: "failed", reason: refusal(r, "a renovação", "customers.renew").message };
    let until = r?.ok ? moved(r.data) : null;
    // A API pode ainda estar renovando quando o prazo acaba: dá mais tempo antes de reler.
    const again = waits || (byPanelApi(cfg) && !r?.ok ? [3_000, 12_000] : [0, 2_000]);
    for (const w of until ? [] : again) { if (w) await sleep(w); until = moved(await read(cfg, c.id).catch(() => null)); if (until) break; }
    if (until) return { status: "renewed", until };
    if (short) return { status: "manual", reason: `O Sigma renovou só até ${brDay(short)}, e foram pagos ${months === 1 ? "1 mês" : `${months} meses`}. Confira no painel antes de tentar de novo.` };
    return { status: "manual", reason: r?.ok ? `O Sigma respondeu, mas o vencimento continua ${brDay(before)}. Confira no painel antes de tentar de novo.` : "O Sigma não confirmou a renovação. Confira no painel antes de tentar de novo." };
  } catch (e) {
    const reason = e instanceof AppError ? e.message : "Não foi possível falar com o Sigma.";
    return sent ? { status: "manual", reason: `${reason} Confira no painel antes de tentar de novo.` } : { status: "failed", reason, ...lineGone(e) };
  }
}

/* ---------- criar, editar, apagar ---------- */
export async function sigmaCreate(cfg, { name, phone = "", packageName: packageId, connections = 1, waits = [0, 2_000], trial = false }) {
  const p = (await packages(cfg)).find((x) => x.id === String(packageId) && x.active && x.trial === trial);
  if (!p) throw new AppError(422, "PANEL_BAD_PACKAGE", "Escolha um pacote da lista.");
  const username = `dtv${crypto.randomInt(10_000_000, 99_999_999)}`; const password = crypto.randomBytes(12).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 10).padEnd(10, "7");
  let r = null;
  try { r = await api(cfg, "POST", "/customers", { body: { server_id: p.serverId, package_id: p.id, username, password, connections, name, ...(phone ? { whatsapp: withDdi(phone) } : {}), note: "Criado pelo DeltaTV", ...(trial ? { trial_hours: p.hours } : bySigmaLogin(cfg) ? { trial_hours: 1 } : {}) /* a tela do Sigma sempre manda; só vale para pacote de teste */ } }); } catch { /* sem resposta: a busca diz se criou */ }
  if (r && !r.ok && r.status < 500) throw refusal(r, "o cadastro", "customers.create");
  let c = r?.ok && r.data?.expires_at ? r.data : null;
  for (const w of c ? [] : waits) { if (w) await sleep(w); c = await byUsername(cfg, String(r?.data?.username || username)).catch(() => null); if (c) break; }
  if (!c) throw new AppError(502, "PANEL_CREATE_UNCONFIRMED", `O Sigma não confirmou o cadastro. Antes de tentar de novo, procure o usuário ${username} no painel, para não criar duas vezes.`);
  const until = seconds(c.expires_at);
  if (!until) throw new AppError(502, "PANEL_CREATE_UNCONFIRMED", `O cliente ${c.username} foi criado, mas o Sigma não informou o vencimento. Veja no painel; não crie de novo.`);
  return { id: String(c.id || ""), sameAccess: String(c.username) === username && String(c.password) === password, username: String(c.username || username), password: String(c.password || password), until, warning: Number(c.connections) && Number(c.connections) !== connections ? `O Sigma criou com ${c.connections} tela(s), e não ${connections}.` : null };
}

/** Teste de integração: cria um cliente num pacote de teste que não gasta crédito. Pelo token, já apaga; por usuário e senha, ele vence sozinho. */
export async function sigmaTrial(cfg) {
  const p = (await packages(cfg)).find((x) => x.trial && x.active && x.free);
  if (!p) throw new AppError(409, "PANEL_UNSUPPORTED", "Não achei um pacote de teste sem custo neste Sigma. Teste criando um cliente à mão em Clientes → Novo cliente.");
  const made = await sigmaCreate(cfg, { name: "Teste DeltaTV", packageName: p.id, connections: p.screens || 1, trial: true, ...(test() ? { waits: [0] } : {}) });
  const removed = !bySigmaLogin(cfg) && !!made.id && await sigmaDelete(cfg, { id: made.id, username: made.username }).then(() => true, () => false);
  return { ...made, removed };
}

/** Uma mudança que devolve o cliente. Sem resposta, relê e confere com `done`. */
async function change(cfg, method, path, body, { id, what, scope, done, trust = false, waits = [0, 2_000] }) {
  let r = null;
  try { r = await api(cfg, method, path, { body }); } catch { /* relê abaixo */ }
  if (r && !r.ok && r.status < 500) throw refusal(r, what, scope);
  if (r?.ok && (trust || done(r.data || {}))) return r.data || {};
  for (const w of waits) { if (w) await sleep(w); const c = await read(cfg, id).catch(() => null); if (c && done(c)) return c; }
  throw new AppError(502, "PANEL_UPDATE_UNCONFIRMED", `O Sigma não confirmou ${what}. Atualize a lista e confira antes de tentar de novo.`);
}
/** O painel pode guardar o telefone sem o 55. */
const samePhone = (a, b) => { const [x, y] = [a, b].map((v) => String(v ?? "").replace(/\D/g, "")); return x === y || (x.length >= 10 && y.length >= 10 && (x.endsWith(y) || y.endsWith(x))); };
/** `patch`: name, phone, notes (ficha); packageName e connections têm chamada própria no Sigma. */
export async function sigmaUpdate(cfg, { id, username, patch, waits }) {
  const c = await exact(cfg, { id, username }); const at = `/customers/${encodeURIComponent(id)}`; const said = [];
  let pack = null;
  if (patch.packageName !== undefined) {
    const fit = (await packages(cfg)).filter((p) => p.serverId === String(c.server_id ?? "") && p.active && !p.trial && (p.id === patch.packageName || p.name === patch.packageName));
    if (fit.length !== 1) throw new AppError(422, "PANEL_BAD_PACKAGE", fit.length ? "Há mais de um pacote com esse nome neste servidor. Troque direto no Sigma." : "Esse pacote não existe no servidor deste cliente.");
    pack = fit[0];
  }
  const card = { ...(patch.name !== undefined ? { name: patch.name } : {}), ...(patch.phone !== undefined ? { whatsapp: withDdi(patch.phone) } : {}), ...(patch.notes !== undefined ? { note: patch.notes || null } : {}) };
  const steps = [
    Object.keys(card).length && ["os dados", () => change(cfg, "PUT", at, card, { id, what: "a edição", scope: "customers.update", waits, trust: !byPanelApi(cfg), done: (x) => Object.entries(card).every(([k, v]) => (k === "whatsapp" ? samePhone(x[k], v) : String(x[k] ?? "").trim() === String(v ?? "").trim())) })],
    pack && ["o pacote", () => change(cfg, "PUT", `${at}/package`, { package_id: pack.id }, { id, what: "a troca de pacote", scope: "customers.change-package", waits, done: (x) => String(x.package_id) === pack.id })],
    patch.connections !== undefined && ["as telas", () => change(cfg, "PUT", `${at}/connections`, { connections: patch.connections }, { id, what: "a troca de telas", scope: "customers.change-connections", waits, done: (x) => Number(x.connections) === patch.connections })],
  ].filter(Boolean);
  let last = c;
  for (const [what, run] of steps) {
    try { last = await run(); said.push(what); }
    catch (e) { if (!said.length) throw e; throw new AppError(e.status || 502, e.code || "PANEL_REFUSED", `Mudei ${said.join(" e ")}, mas não ${what}. ${e.message}`); }
  }
  if ((bySigmaLogin(cfg) || byPanelApi(cfg)) && said.length && !pack && patch.connections === undefined) { // a tela regrava a ficha toda: confere que nada além do pedido mudou
    const after = await read(cfg, id).catch(() => null); const names = { plan_price: "o preço", package_id: "o pacote", connections: "as telas", expires_at: "o vencimento", username: "o usuário", password: "a senha", status: "a situação" };
    const odd = after ? Object.keys(names).filter((k) => String(after[k] ?? "") !== String(c[k] ?? "")).map((k) => names[k]) : [];
    if (odd.length) throw new AppError(502, "PANEL_UPDATE_SIDE_EFFECT", `O Sigma salvou, mas também mudou ${odd.join(", ")} deste cliente. Confira a ficha dele no painel.`);
  }
  return { until: seconds(last.expires_at) };
}
/** Bloqueia ou libera, pela tela do Sigma. O botão de lá só inverte: por isso lê antes e não repete. */
export async function sigmaBlock(cfg, { id, username, on }) {
  const want = on ? "INACTIVE" : "ACTIVE"; const c = await exact(cfg, { id, username });
  const there = (x) => !!x && (on ? x.status === "INACTIVE" : x.status !== "INACTIVE"); // liberado pode continuar vencido ou em teste
  if (there(c)) return { ok: true };
  let r = null; try { r = await api(cfg, "PUT", `/customers/${encodeURIComponent(id)}/toggle-status`, { body: { status: want } }); } catch { /* confere abaixo */ }
  if (r && !r.ok && r.status < 500) throw refusal(r, on ? "o bloqueio" : "a liberação", "customers.update");
  if (!there(await read(cfg, id).catch(() => null))) throw new AppError(502, "PANEL_UPDATE_UNCONFIRMED", "O Sigma não confirmou. Atualize a lista e confira.");
  return { ok: true };
}
/** Dias de cortesia: soma ao vencimento. */
export async function sigmaCourtesy(cfg, { id, username, days, waits }) {
  const c = await exact(cfg, { id, username }); const before = seconds(c.expires_at) || 0;
  const after = await change(cfg, "POST", `/customers/${encodeURIComponent(id)}/courtesy-days`, { days }, { id, what: "os dias de cortesia", scope: "customers.courtesy-days", waits, done: (x) => (seconds(x.expires_at) || 0) >= before + HALF_DAY });
  return { until: seconds(after.expires_at) };
}
/** Manda o cadastro de novo para o servidor, quando o cliente está certo no painel mas não abre. */
export async function sigmaResync(cfg, { id, username }) {
  await exact(cfg, { id, username });
  const r = await api(cfg, "POST", `/customers/${encodeURIComponent(id)}/resync`);
  if (!r.ok) throw refusal(r, "a sincronização", "customers.resync");
  return { ok: true };
}
export async function sigmaDelete(cfg, { id, username }) {
  await exact(cfg, { id, username });
  let r = null; try { r = await api(cfg, "DELETE", `/customers/${encodeURIComponent(id)}`); } catch { /* confere abaixo */ }
  if (r && !r.ok && r.status !== 404 && r.status < 500) throw refusal(r, "a exclusão", "customers.delete");
  const after = await api(cfg, "GET", `/customers/${encodeURIComponent(id)}`).catch(() => null);
  if (!(after?.status === 404 || after?.data?.deleted_at)) throw new AppError(502, "PANEL_DELETE_UNCONFIRMED", "O Sigma não confirmou a exclusão. Atualize a lista e confira antes de tentar de novo.");
  return { ok: true };
}

/** DNS da revenda em cada servidor: o próprio ou, sem ele, o que as listas usam. */
export async function sigmaDomains(cfg) {
  const rows = (await get(cfg, "/me/dns", "a consulta dos DNS", "me.dns.read")).data || []; const out = new Map();
  for (const r of rows) {
    let u; try { const raw = String(r.dns || r.inherited_dns || "").trim(); u = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`); } catch { continue; }
    if (u.hostname && !out.has(u.hostname)) out.set(u.hostname.toLowerCase(), { host: u.hostname.toLowerCase(), name: String(r.server_name || ""), isDefault: false, url: u.origin });
  }
  return [...out.values()];
}
