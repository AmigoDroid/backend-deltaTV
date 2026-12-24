/*
 * XUI.one pela API com chave (código de acesso + api_key). Existem duas APIs, conforme a chave:
 *   - revenda ("packages"): o período e o valor vêm do PACOTE; renovar = edit_line com o pacote, e desconta crédito;
 *   - administrador ("get_packages"): renovar = edit_line com a data.
 *
 * Cuidados (documentação pública e relatos de integração):
 *   - na edição, o que não é enviado pode ser APAGADO (canais, formatos, IPs). Por isso a linha é lida antes, tudo volta junto,
 *     e ela é lida de novo depois: se os canais sumiram, tentamos devolver; se não der, a revenda é avisada na hora;
 *   - o vencimento é enviado como data escrita, não como número;
 *   - a lista vem em páginas (50 por padrão), mesmo quando pedimos mais.
 */
import crypto from "node:crypto";
import { AppError } from "../../shared/errors.js";
import { addMonthsSec, sleep, lineGone } from "./panel-renew.util.js";
import { mask, request } from "./trial-generator.service.js";

const HALF_DAY = 43_200;
const now = () => Math.floor(Date.now() / 1000);
const yes = (v) => v === true || Number(v) === 1;
const list = (v) => { if (Array.isArray(v)) return v; try { const j = JSON.parse(v || "[]"); return Array.isArray(j) ? j : []; } catch { return []; } };
/** Número (segundos) ou data escrita → segundos. null = não vence. */
const seconds = (v) => { const n = Number(v); if (Number.isFinite(n) && n > 1e8) return n; const t = v && Number.isNaN(n) ? Date.parse(String(v).replace(" ", "T")) : NaN; return Number.isFinite(t) ? Math.floor(t / 1000) : null; };
/** Data com o fuso de Brasília; `plain` é a forma simples, para versões que só aceitam o dia. */
export const xuiDate = (sec, plain = false) => { const t = new Date((sec - 3 * 3600) * 1000).toISOString().slice(0, 19).replace("T", " "); return plain ? t.slice(0, 10) : `${t} -03:00`; };

async function api(cfg, action, params = [], method = "GET") {
  const u = new URL(cfg.url.endsWith("/") ? cfg.url : `${cfg.url}/`); // sem a barra final, muitos painéis respondem 301 ou 404
  u.search = "";
  u.searchParams.set("api_key", cfg.apiKey); u.searchParams.set("action", action);
  const pairs = Array.isArray(params) ? params : Object.entries(params);
  if (method === "GET") for (const [k, v] of pairs) u.searchParams.append(k, String(v));
  const res = await request({ method, url: u.href, maxBody: 12 * 1024 * 1024, headers: method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {},
    body: method === "POST" ? new URLSearchParams(pairs.map(([k, v]) => [k, String(v)])).toString() : null }, 0);
  let j = null; try { j = JSON.parse(res.text); } catch { /* página */ }
  if (j === null || typeof j !== "object") throw new AppError(502, "RENEW_PANEL_ANSWER", `O XUI não respondeu como API (HTTP ${res.status}). Confira o endereço, com o código de acesso no fim, e a API Key.`);
  const status = Array.isArray(j) ? "STATUS_SUCCESS" : String(j.status ?? (j.data !== undefined ? "STATUS_SUCCESS" : ""));
  return { ok: res.status < 400 && (status === "STATUS_SUCCESS" || status === "1" || status === "true"), status, data: Array.isArray(j) ? j : j.data, total: Number(j.recordsFiltered ?? j.recordsTotal ?? j.total) || 0, error: mask(String(j.error || j.message || ""), [cfg.apiKey]).slice(0, 160) };
}
const WHY = { STATUS_INSUFFICIENT_CREDITS: "sem crédito suficiente", STATUS_NO_PERMISSIONS: "sua conta não tem permissão para isso", STATUS_INVALID_PACKAGE: "pacote inválido para a sua conta",
  STATUS_INVALID_API_KEY: "API Key inválida", STATUS_INVALID_DATE: "data não aceita", STATUS_EXISTS_USERNAME: "esse usuário já existe", STATUS_NO_TRIALS: "sem testes disponíveis" };
const refused = (r) => WHY[r.status] || r.error || r.status || "sem detalhe";
const refusal = (r, what) => new AppError(502, "PANEL_REFUSED", `O XUI recusou ${what}: ${refused(r)}.`);

const monthsOf = (p) => {
  if (Number(p.duration_months) > 0) return Number(p.duration_months);
  const n = Number(p.official_duration); if (!n) return null;
  const unit = String(p.official_duration_in || "months").toLowerCase();
  return unit.startsWith("month") ? n : unit.startsWith("year") ? n * 12 : unit.startsWith("day") && n % 30 === 0 ? n / 30 : null;
};
const pack = (p) => ({ id: String(p.id), name: String(p.package_name ?? p.name ?? `Pacote ${p.id}`), months: monthsOf(p), credits: Number(p.official_credits ?? p.credits) || 0,
  official: p.is_official === undefined ? !yes(p.is_trial) : yes(p.is_official), bouquets: list(p.bouquets).map(Number).filter(Boolean), outputs: list(p.output_formats).map(Number).filter(Boolean), screens: Number(p.max_connections) || 0 });

const known = new Map(); // pacotes e tipo da chave, por 5 minutos
/** Descobre o tipo da chave pela consulta de pacotes que ela aceita. */
async function account(cfg) {
  const key = crypto.createHash("sha256").update(`${cfg.url}|${cfg.apiKey}`).digest("hex");
  const hit = known.get(key); if (hit && hit.at > Date.now() - 300_000) return hit;
  let r = await api(cfg, "packages"); let reseller = true;
  if (!r.ok || !Array.isArray(r.data)) { const a = await api(cfg, "get_packages"); if (a.ok && Array.isArray(a.data)) { r = a; reseller = false; } else throw refusal(a.status === "STATUS_INVALID_API_KEY" ? a : r, "a consulta de pacotes"); }
  const out = { at: Date.now(), reseller, packages: r.data.map(pack).filter((p) => p.official) };
  if (known.size > 500) known.clear();
  known.set(key, out); return out;
}

const row = (l) => ({ id: String(l.id), username: String(l.username ?? ""), password: String(l.password ?? ""), until: seconds(l.exp_date), trial: yes(l.is_trial), screens: Number(l.max_connections) || 0, online: Number(l.active_connections) || 0,
  notes: String(l.reseller_notes || l.admin_notes || ""), notesField: !l.reseller_notes && l.admin_notes ? "admin_notes" : "reseller_notes", packageId: l.package_id ? String(l.package_id) : "", packageName: l.package_name ? String(l.package_name) : "",
  blocked: (l.enabled !== undefined && !yes(l.enabled)) || (l.admin_enabled !== undefined && !yes(l.admin_enabled)) });

/** Todas as linhas da conta. `stop` encerra a busca quando já achou. */
async function lines(cfg, { search = "", stop = null } = {}) {
  const out = []; const seen = new Set(); const size = 1000;
  for (let turn = 0; turn < 400; turn += 1) {
    const r = await api(cfg, "get_lines", { start: out.length, limit: size, length: size, ...(search ? { search, "search[value]": search } : {}) });
    if (!r.ok) throw refusal(r, "a consulta de clientes");
    const fresh = (Array.isArray(r.data) ? r.data : Object.values(r.data || {})).filter((l) => l?.id && !seen.has(String(l.id)));
    for (const l of fresh) { seen.add(String(l.id)); out.push(row(l)); }
    if (!fresh.length || (stop && out.some(stop)) || (r.total ? out.length >= r.total : fresh.length < 50)) break;
  }
  return out;
}
async function find(cfg, username) {
  const exact = (l) => l.username === username;
  const near = await lines(cfg, { search: username, stop: exact });
  const all = near.some((l) => l.username.toLowerCase() === username.toLowerCase()) ? near : await lines(cfg, { stop: exact }); // há versões em que a busca não filtra ou não acha
  const hit = all.find(exact) || all.find((l) => l.username.toLowerCase() === username.toLowerCase());
  if (!hit) throw new AppError(404, "RENEW_LINE_NOT_FOUND", `O XUI não encontrou a linha ${username} na sua conta.`);
  return hit;
}
const full = async (cfg, id) => { const r = await api(cfg, "get_line", { id }); return r.ok && r.data && typeof r.data === "object" ? r.data : null; };
/** O cliente da tela tem de ser o mesmo do painel agora: id e usuário. */
async function same(cfg, { id, username }) {
  const l = await full(cfg, id);
  if (!l || String(l.username) !== username) throw new AppError(404, "PANEL_CLIENT_NOT_FOUND", "Este cliente não está mais na lista do painel. Atualize a lista.");
  return l;
}

/** O que a linha já tem, para a edição não apagar. `brackets` usa a outra forma de enviar listas. */
function keep(l, brackets = false) {
  const out = []; const put = (k, v) => { if (v !== undefined && v !== null && v !== "") out.push([k, v]); };
  const many = (k, vals) => { if (vals.length) { if (brackets) for (const v of vals) out.push([`${k}[]`, v]); else out.push([k, JSON.stringify(vals)]); } };
  many("bouquets_selected", list(l.bouquet).map(Number).filter(Boolean));
  const outputs = list(l.allowed_outputs); if (outputs.length) { out.push(["allowed_outputs", JSON.stringify(outputs)]); for (const v of outputs) out.push(["access_output[]", v]); }
  for (const k of ["allowed_ips", "allowed_ua"]) for (const v of list(l[k])) out.push([`${k}[]`, v]);
  for (const k of ["username", "password", "member_id", "max_connections", "admin_notes", "reseller_notes", "contact", "forced_country", "package_id"]) put(k, l[k]);
  for (const k of ["is_isplock", "is_restreamer", "bypass_ua"]) if (yes(l[k])) out.push([k, 1]); // marcadas só quando já estavam
  return out;
}
const gone = (before, after) => (list(before.bouquet).length > 0 && list(after.bouquet).length === 0) || (list(before.allowed_outputs).length > 0 && after.allowed_outputs !== undefined && list(after.allowed_outputs).length === 0);

/**
 * Edita e confere. `patch` são pares; `sec` é o vencimento novo. Com pacote, os canais são os do pacote e não são reenviados.
 * Devolve { r, after, lost }: resposta, linha relida e se os canais se perderam mesmo depois de tentar devolver.
 */
async function edit(cfg, before, patch, { sec = null, waits = [0, 2_000], done = () => true } = {}) {
  const withPackage = patch.some(([k]) => k === "package");
  const names = new Set([...patch.map(([k]) => k), ...(sec ? ["exp_date"] : [])]);
  const body = (date, brackets) => [["id", before.id], ...(withPackage ? [] : keep(before, brackets).filter(([k]) => !names.has(k))), ...patch, ...(date ? [["exp_date", date]] : [])];
  // Sem data na ficha enviada, há versões que tiram o vencimento: na edição comum ele volta junto.
  const current = withPackage ? null : sec || seconds(before.exp_date);
  let r = null; let net = "";
  try {
    r = await api(cfg, "edit_line", body(current && xuiDate(current)), "POST");
    if (!r.ok && r.status === "STATUS_INVALID_DATE") r = await api(cfg, "edit_line", body(xuiDate(current, true)), "POST"); // recusada: nada foi gravado
  } catch (e) { net = e.message; }
  let after = null;
  for (const w of r && !r.ok ? [0] : waits) { if (w) await sleep(w); after = await full(cfg, before.id).catch(() => null); if (after && done(after)) break; }
  let lost = !!after && gone(before, after);
  if (lost) {
    const exp = seconds(after.exp_date);
    await api(cfg, "edit_line", [["id", before.id], ...keep({ ...after, bouquet: before.bouquet, allowed_outputs: before.allowed_outputs }, true), ...(exp ? [["exp_date", xuiDate(exp)]] : [])], "POST").catch(() => {});
    after = await full(cfg, before.id).catch(() => after); lost = gone(before, after);
  }
  return { r, net, after, lost };
}
const LOST = "o painel tirou os canais desta linha ao salvar. Abra o cliente no XUI e marque os canais de novo.";

/** Pacote para renovar numa conta de revenda: o escolhido, o configurado para o período, o da própria linha, ou o único daquele período. */
export function xuiPickPackage(packages, { months, packageId = "", configured = "", current = "" }) {
  const ofPeriod = packages.filter((p) => p.months === months);
  const id = packageId || configured || (ofPeriod.some((p) => p.id === current) ? current : ofPeriod.length === 1 ? ofPeriod[0].id : "");
  return id || null;
}
const noPackage = (months) => new AppError(422, "RENEW_NO_PACKAGE", `Não sei qual pacote do XUI usar para ${months === 1 ? "1 mês" : `${months} meses`}. Informe o ID do pacote desse período em Painéis → Editar painel.`);

export async function xuiLookup(cfg, { username, months }) {
  const [acc, l] = await Promise.all([account(cfg), find(cfg, username)]);
  const id = acc.reseller ? xuiPickPackage(acc.packages, { months, configured: cfg.packages?.[months], current: l.packageId }) : null;
  if (acc.reseller && !id) throw noPackage(months);
  return { until: l.until, trial: l.trial, reseller: acc.reseller, plan: id ? `Pacote: ${acc.packages.find((p) => p.id === id)?.name || id}` : `Novo vencimento: ${xuiDate(addMonthsSec(Math.max(l.until || 0, now()), months), true).split("-").reverse().join("/")}` };
}

/** Devolve o mesmo formato do Neey: { status, until?, reason?, already? }. */
export async function xuiRenew(cfg, { username, months, paidUntil = 0, retry = false, packageId = "", waits }) {
  let sent = false;
  try {
    const acc = await account(cfg);
    const l = await find(cfg, username);
    if (retry && l.until && paidUntil && l.until >= paidUntil - 3 * HALF_DAY) return { status: "renewed", until: l.until, already: true };
    if (!l.until) return { status: "manual", reason: "Esta linha não tem vencimento no XUI. Confira no painel." };
    const before = await full(cfg, l.id);
    if (!before) return { status: "failed", reason: "O XUI não mostrou os dados desta linha. Nada foi alterado." };
    const from = Math.max(l.until, now()); const moved = (x) => (seconds(x.exp_date) || 0) >= from + HALF_DAY;
    let out;
    if (acc.reseller) {
      const id = xuiPickPackage(acc.packages, { months, packageId, configured: cfg.packages?.[months], current: l.packageId });
      if (!id) throw noPackage(months);
      sent = true; out = await edit(cfg, before, [["package", id]], { waits, done: moved });
    } else { sent = true; out = await edit(cfg, before, [], { sec: Math.max(paidUntil, addMonthsSec(from, months)), waits, done: moved }); }
    const { r, net, after, lost } = out;
    if (after && moved(after)) return lost ? { status: "manual", reason: `Renovou até ${xuiDate(seconds(after.exp_date), true).split("-").reverse().join("/")}, mas ${LOST}` } : { status: "renewed", until: seconds(after.exp_date) };
    if (lost) return { status: "manual", reason: `O vencimento não mudou, e ${LOST}` };
    if (r && !r.ok) return { status: "failed", reason: `O XUI recusou a renovação: ${refused(r)}.` };
    return { status: "manual", reason: net ? "O XUI não respondeu à renovação. Confira no painel antes de tentar de novo." : "O XUI respondeu, mas o vencimento não mudou. Confira no painel antes de tentar de novo." };
  } catch (e) {
    const reason = e instanceof AppError ? e.message : "Não foi possível falar com o XUI.";
    if (e.code === "RENEW_NO_PACKAGE") return { status: "manual", reason };
    return sent ? { status: "manual", reason: `${reason} Confira no painel antes de tentar de novo.` } : { status: "failed", reason, ...lineGone(e) };
  }
}

export async function xuiClients(cfg) {
  const acc = await account(cfg);
  const [all, me] = await Promise.all([lines(cfg), acc.reseller ? api(cfg, "user_info").catch(() => null) : null]);
  const names = new Map(acc.packages.map((p) => [p.id, p.name]));
  const credits = me?.ok && me.data?.credits != null ? Number(me.data.credits) : NaN;
  return { reseller: acc.reseller, account: Number.isFinite(credits) ? { credits, monthly: false } : null, clients: all.map(({ notesField: _n, packageId, packageName, ...l }) => ({ ...l, name: "", phone: "", price: 0, package: packageName || names.get(packageId) || "" })) };
}
export const xuiPackages = async (cfg) => { const a = await account(cfg); return { period: a.reseller ? "package" : "months", packages: a.packages.map(({ id, name, months, credits }) => ({ id, name, months, credits: a.reseller ? credits : 0 })) }; };

export async function xuiCreate(cfg, { name, phone = "", packageName: packageId, connections = 1, months = 1, waits = [0, 2_000] }) {
  const acc = await account(cfg);
  const p = acc.packages.find((x) => x.id === String(packageId));
  if (!p) throw new AppError(422, "PANEL_BAD_PACKAGE", "Escolha um pacote da lista.");
  const username = `dtv${crypto.randomInt(10_000_000, 99_999_999)}`; const password = crypto.randomBytes(12).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 10).padEnd(10, "7");
  const label = [name, phone].filter(Boolean).join(" - ");
  const until = addMonthsSec(now(), months);
  let body;
  if (acc.reseller) body = () => [["package", p.id], ["trial", 0], ["username", username], ["password", password], ["reseller_notes", label]];
  else {
    const me = await api(cfg, "user_info");
    body = (plain) => [["username", username], ["password", password], ["exp_date", xuiDate(until, plain)], ["max_connections", connections], ["reseller_notes", label], ["package_id", p.id], ["package", p.id],
      ...(me.ok && me.data?.id ? [["member_id", me.data.id]] : []), ...keep({ bouquet: p.bouquets, allowed_outputs: p.outputs.length ? p.outputs : [1, 2, 3] })];
  }
  let r = null;
  try { r = await api(cfg, "create_line", body(false), "POST"); if (!r.ok && r.status === "STATUS_INVALID_DATE") r = await api(cfg, "create_line", body(true), "POST"); } catch { /* a lista diz se criou */ }
  if (r && !r.ok) throw refusal(r, "o cadastro");
  for (const w of waits) {
    if (w) await sleep(w);
    const l = await find(cfg, username).catch(() => null);
    if (!l) continue;
    let line = await full(cfg, l.id).catch(() => null); let warning = null;
    if (line && !list(line.bouquet).length && p.bouquets.length) {
      const fixed = await edit(cfg, { ...line, bouquet: p.bouquets }, [], { waits: [0] }).catch(() => null); line = fixed?.after || line;
      if (!list(line.bouquet).length) warning = "O cliente foi criado sem canais. Abra ele no XUI e marque os canais do pacote.";
    }
    return { username: l.username, password: l.password || password, until: l.until, warning };
  }
  throw new AppError(502, "PANEL_CREATE_UNCONFIRMED", `O XUI não confirmou o cadastro. Antes de tentar de novo, procure o usuário ${username} no painel, para não criar duas vezes.`);
}

/** `patch`: { notes, connections, until } — telas e data só com chave de administrador (na revenda vêm do pacote). */
export async function xuiUpdate(cfg, { id, username, patch, waits }) {
  const acc = await account(cfg);
  if (acc.reseller && (patch.connections !== undefined || patch.until)) throw new AppError(409, "PANEL_CREDIT_ACCOUNT", "Na conta de revenda do XUI, telas e vencimento vêm do pacote. Use Renovar.");
  const before = await same(cfg, { id, username });
  const pairs = [...(patch.notes !== undefined ? [[row(before).notesField, patch.notes]] : []), ...(patch.connections !== undefined ? [["max_connections", patch.connections]] : [])];
  const sec = patch.until ? Math.floor(Date.parse(`${patch.until}T23:59:59-03:00`) / 1000) : null;
  const saved = (x) => (patch.connections === undefined || Number(x.max_connections) === patch.connections) && (!sec || Math.abs((seconds(x.exp_date) || 0) - sec) < 86_400) && (patch.notes === undefined || String(x[row(before).notesField] ?? "").trim() === patch.notes);
  const { r, after, lost } = await edit(cfg, before, pairs, { sec, waits, done: saved });
  if (lost) throw new AppError(502, "PANEL_LOST_CHANNELS", `Atenção: ${LOST}`);
  if (r && !r.ok) throw refusal(r, "a edição");
  if (!after || !saved(after)) throw new AppError(502, "PANEL_UPDATE_UNCONFIRMED", "O XUI não confirmou a edição. Atualize a lista e confira antes de tentar de novo.");
  return { until: seconds(after.exp_date) };
}

/** Bloqueia ou libera, sem mudar mais nada na linha. */
export async function xuiBlock(cfg, { id, username, on }) {
  await same(cfg, { id, username });
  const r = await api(cfg, on ? "disable_line" : "enable_line", { id }, "POST").catch(() => null);
  if (r && !r.ok) throw refusal(r, on ? "o bloqueio" : "a liberação");
  const after = await full(cfg, id).catch(() => null);
  if (!after || row(after).blocked !== on) throw new AppError(502, "PANEL_UPDATE_UNCONFIRMED", "O XUI não confirmou. Atualize a lista e confira.");
  return { ok: true };
}
/** Exclusão definitiva: o XUI não tem lixeira. */
export async function xuiDelete(cfg, { id, username }) {
  await same(cfg, { id, username });
  const r = await api(cfg, "delete_line", { id }, "POST").catch(() => null);
  if (r && !r.ok) throw refusal(r, "a exclusão");
  let still = true; try { still = !!(await full(cfg, id))?.username; } catch { /* sem leitura não há confirmação */ }
  if (still) throw new AppError(502, "PANEL_DELETE_UNCONFIRMED", "O XUI não confirmou a exclusão. Atualize a lista e confira antes de tentar de novo.");
  return { ok: true };
}
export async function xuiAccess(cfg, ref) { const l = await same(cfg, ref); return { username: String(l.username), password: String(l.password ?? "") }; }
export async function xuiCheck(cfg) {
  const acc = await account(cfg);
  const [me, some] = await Promise.all([api(cfg, "user_info"), api(cfg, "get_lines", { start: 0, limit: 1, length: 1 })]);
  if (!some.ok) throw refusal(some, "a consulta de clientes");
  return { ok: true, clients: some.total || (await lines(cfg)).length, credits: acc.reseller && me.ok ? Number(me.data?.credits ?? NaN) || 0 : null, account: acc.reseller ? "revenda" : "administrador" };
}
