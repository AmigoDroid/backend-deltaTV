/*
 * Painéis Streaming Pro: o Neey Imports (tipo "neey") e os de outras marcas (tipo "login"): trabalha com o usuário e a senha do próprio painel (ele não tem API com token fixo; a sessão dura 8 horas).
 *
 * entra (ou reaproveita a sessão aberta, ver withSession) → acha o cliente pelo usuário da lista → renova → lê a lista de novo para PROVAR a data.
 *   - teste ou vencido: POST /api/activate_trial { id, days } (conta de hoje);
 *   - cliente em dia: POST /api/update_client com a ficha como está e só o vencimento novo, para não perder os dias que já tem.
 *     Só em conta "mensalista": em conta por crédito a edição poderia renovar sem descontar, e isso é decisão do dono do painel.
 * is_special_admin vai sempre falso: a revenda só age com as permissões dela.
 */
import { createHash, randomInt } from "node:crypto";
import { AppError } from "../../shared/errors.js";
import { addMonthsSec, sleep, lineGone } from "./panel-renew.util.js";
import { panelSays, request } from "./trial-generator.service.js";

export const NEEY_URL = "https://painel.neeyimports.sbs";
const HALF_DAY = 43_200;
const origin = (cfg) => new URL(cfg.url || NEEY_URL).origin;

/** "2027-01-22 23:59:59" ou "2027-01-15" (horário de Brasília) → segundos. */
export function neeyExpiry(value) {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}:\d{2}))?/.exec(String(value ?? ""));
  if (!m) return null;
  const t = Date.parse(`${m[1]}T${m[2] || "23:59:59"}-03:00`);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}
export const neeyDate = (sec) => new Date((sec - 3 * 3600) * 1000).toISOString().slice(0, 19).replace("T", " ");

async function call(cfg, path, { method = "GET", token = "", body = null } = {}) {
  const res = await request({ method, url: `${origin(cfg)}${path}`, maxBody: 12 * 1024 * 1024,
    headers: { ...(token ? { authorization: `Bearer ${token}`, cookie: `gp_session=${token}` } : {}) /* a tela do painel usa o cookie na maioria das rotas */, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : null }, 0);
  let json = null; try { json = JSON.parse(res.text); } catch { /* página */ }
  // Ao salvar, o painel pode responder só com o status 200 e o corpo vazio: quem confirma é a leitura da lista.
  if (json === null && res.status < 300 && !String(res.text || "").trim()) json = {};
  if (json === null || typeof json !== "object") throw new AppError(502, "RENEW_PANEL_ANSWER", `O painel não respondeu como esperado (HTTP ${res.status}). Se continuar, ele pode estar bloqueando o servidor DeltaTV: fale com o dono do painel.`);
  return { ok: res.status < 400 && json.success !== false && !json.error, status: res.status, json, said: panelSays(res.text) };
}

/**
 * Sessões abertas: uma por acesso (endereço, usuário e senha), só na memória deste processo, por PANEL_SESSION_MINUTES
 * minutos a partir do login (padrão 30; 0 = entrar e sair em cada ação). O painel não é avisado a cada uso.
 */
const sessions = new Map(); const byToken = new Map();
const keepMs = () => { const m = Number(process.env.PANEL_SESSION_MINUTES || (process.env.NODE_ENV === "test" ? 0 : 30)); return m > 0 ? Math.min(m, 240) * 60_000 : 0; };
const keyOf = (cfg) => createHash("sha256").update(JSON.stringify([cfg.type, origin(cfg), cfg.userId, cfg.apiKey])).digest("hex");
const EXPIRED = /n[ãa]o (autenticad|autorizad)|sess[ãa]o (expirad|inv[áa]lid|encerrad)|token (expirad|inv[áa]lid)|unauthori[sz]ed|unauthenticated|fa[çc]a login/i;
const refusedSession = (r) => !r.ok && (r.status === 401 || EXPIRED.test(r.said || ""));

/** Entra de novo quando o painel derrubou a sessão, ou para confirmar algo (`alive`: a antiga ainda vale, então sai dela). Pedidos juntos dividem o mesmo login. */
async function enterAgain(e, usedToken, alive = false) {
  if (e.s.token !== usedToken) return; // outro pedido já entrou de novo
  e.entering ||= login(e.cfg).then(async (s) => { Object.assign(e.s, s); byToken.set(s.token, e); e.proven = false; e.runs = 1; if (alive && s.token !== usedToken) await leave(e.cfg, usedToken); }).finally(() => { e.entering = null; });
  await e.entering;
}
/**
 * Chamada ao painel. Se a sessão REAPROVEITADA foi recusada, entra de novo e repete uma vez: recusa por falta de sessão quer dizer
 * que nada foi executado. Resposta que não dá para entender só é repetida em leitura; numa gravação, quem chama confere na lista.
 */
async function api(cfg, path, options = {}) {
  const e = byToken.get(options.token);
  if (!e) return call(cfg, path, options);
  const token = e.s.token; const stale = e.proven; // só desconfia da sessão que já funcionou antes
  const again = async () => { await enterAgain(e, token); return call(cfg, path, { ...options, token: e.s.token }); };
  let r;
  try { r = await call(cfg, path, { ...options, token }); }
  catch (err) { if (stale && (options.method || "GET") === "GET" && err.code === "RENEW_PANEL_ANSWER" && /\/api\/clients$/.test(path.split("?")[0])) return again(); throw err; }
  if (r.ok) e.proven = true; else if (stale && refusedSession(r)) return again();
  return r;
}

/** O endereço não tem o sistema do Neey: diz o que dá para reconhecer na página de entrada, para a revenda saber o que fazer. */
async function incompatible(cfg) {
  let page = ""; try { page = (await request({ method: "GET", url: `${origin(cfg)}/` }, 3)).text || ""; } catch { /* sem página, sem dica */ }
  const system = /xui\.?one|\bXUI\b/i.test(page) ? "XUI.one" : /xtream[\s-]*(ui|codes)/i.test(page) ? "Xtream UI / Xtream Codes (antigo)" : /\bsigma\b/i.test(page) ? "Sigma" : "";
  const captcha = /turnstile|recaptcha|hcaptcha/i.test(page);
  return new AppError(422, "PANEL_INCOMPATIBLE", `Este endereço não é de um painel Streaming Pro, e não dá para ligar só com usuário e senha.${captcha ? " A entrada dele pede captcha." : ""} ${system ? `Ele parece ser ${system}: escolha esse tipo na lista.` : "Se ele tiver API ou link de renovação, escolha o tipo correspondente na lista."}`);
}

async function login(cfg) {
  if (cfg.type === "login") {
    // 403, 429 e 503 com página costumam ser bloqueio do servidor, não sistema diferente: api() já explica.
    const res = await request({ method: "POST", url: `${origin(cfg)}/api/login`, headers: { "content-type": "application/json" }, body: JSON.stringify({ username: cfg.userId, password: cfg.apiKey }) }, 0);
    let j = null; try { j = JSON.parse(res.text); } catch { /* página */ }
    if (j?.session_token && j.user?.id) return { token: j.session_token, user: j.user };
    const refused = j && typeof j === "object" && ([400, 401, 403, 422].includes(res.status) || j.success === false) && ![404, 405].includes(res.status);
    if (!refused) { if (!j && [403, 429, 503].includes(res.status)) throw new AppError(502, "RENEW_PANEL_ANSWER", `O painel bloqueou o servidor DeltaTV (HTTP ${res.status}). Fale com o dono do painel.`); throw await incompatible(cfg); }
    throw new AppError(422, "RENEW_LOGIN", "O painel não aceitou o usuário e a senha. Confira e digite de novo.");
  }
  const r = await api(cfg, "/api/login", { method: "POST", body: { username: cfg.userId, password: cfg.apiKey } });
  if (!r.ok || !r.json.session_token || !r.json.user?.id) throw new AppError(422, "RENEW_LOGIN", "O painel não aceitou o usuário e a senha. Confira os dados em Painéis → Editar painel.");
  return { token: r.json.session_token, user: r.json.user };
}
const leave = (cfg, token) => call(cfg, "/api/logout", { method: "POST", token, body: {} }).catch(() => {});
/** Tira a sessão de uso e sai do painel assim que ninguém mais estiver usando. */
async function close(e) {
  if (sessions.get(e.key) === e) sessions.delete(e.key);
  clearTimeout(e.timer); e.over = true;
  if (e.uses || !e.s || e.left) return;
  e.left = true; const { token } = e.s;
  for (const [t, x] of byToken) if (x === e) byToken.delete(t);
  await leave(e.cfg, token);
}
/** Encerra a sessão guardada de um acesso (senha trocada, painel removido ou teste do acesso, que precisa entrar de verdade). */
export async function neeyEndSession(cfg) { const e = sessions.get(keyOf(cfg)); if (e) await close(e); }

/** Executa com a sessão aberta deste acesso, ou entra. Erro que deixa dúvida sobre a sessão a encerra: a próxima ação entra de novo. */
async function withSession(cfg, fn) {
  const ms = keepMs();
  if (!ms) { const s = await login(cfg); try { return await fn(s); } finally { await leave(cfg, s.token); } }
  const key = keyOf(cfg); let e = sessions.get(key);
  if (!e) {
    e = { key, cfg, uses: 0, runs: 0 }; const made = e; sessions.set(key, made);
    e.ready = login(cfg).then((s) => { made.s = { ...s }; byToken.set(s.token, made); if (!made.over) { made.timer = setTimeout(() => close(made), ms); made.timer.unref?.(); } });
  }
  e.uses += 1; e.runs += 1;
  try { await e.ready; return await fn(e.s); }
  catch (err) { if (!(err instanceof AppError) || ["RENEW_PANEL_ANSWER", "RENEW_LOGIN"].includes(err.code)) { sessions.get(key) === e && sessions.delete(key); e.over = true; } throw err; }
  finally { e.uses -= 1; if (e.over) await close(e); }
}
async function listClients(cfg, { token, user }) {
  const q = new URLSearchParams({ reseller_user: user.username, reseller_id: String(user.id) });
  const read = async (t) => { const x = await api(cfg, `/api/clients?${q}`, { token: t }); return { r: x, rows: Array.isArray(x.json) ? x.json : Array.isArray(x.json.clients) ? x.json.clients : null }; };
  let { r, rows } = await read(token);
  // Lista vazia numa sessão reaproveitada pode ser sessão derrubada sem aviso: confirma uma vez com um login novo.
  const e = byToken.get(token);
  if (r.ok && rows && !rows.length && e && e.runs > 1 && !e.empty) { await enterAgain(e, e.s.token, true); ({ r, rows } = await read(e.s.token)); e.empty = r.ok && !!rows && !rows.length; }
  if (!r.ok || !rows) throw new AppError(502, "RENEW_PANEL_ANSWER", "O painel não devolveu a lista de clientes.");
  return rows;
}
/** Lixeira do painel: ele move para lá os testes vencidos e guarda por 90 dias. Só complementa: se falhar, segue sem ela. */
async function listTrash(cfg, { token, user }) {
  const q = new URLSearchParams({ reseller_user: user.username, reseller_id: String(user.id) });
  try { const r = await api(cfg, `/api/clients/trash?${q}`, { token }); return r.ok && Array.isArray(r.json.items) ? r.json.items : null; } catch { return null; }
}
async function findClient(cfg, s, username) {
  const rows = await listClients(cfg, s);
  const hit = rows.find((c) => !c?.deleted_at && String(c?.username ?? "") === String(username));
  const old = hit?.id ? null : (await listTrash(cfg, s))?.find((c) => String(c?.username ?? "") === String(username));
  if (old) throw Object.assign(new AppError(409, "RENEW_LINE_IN_TRASH", `O usuário ${username} está na lixeira do painel. Restaure o cliente lá e tente de novo.`), { was: { package: String(old.package || ""), connections: Number(old.connections) || 1 } });
  if (!hit?.id) throw new AppError(404, "RENEW_LINE_NOT_FOUND", `Não achei o usuário ${username} na sua lista de clientes do painel.`);
  return hit;
}

/** Só consulta: confere o login e mostra o cliente como está no painel. */
export const neeyLookup = (cfg, username) => withSession(cfg, async (s) => {
  const c = await findClient(cfg, s, username);
  return { until: neeyExpiry(c.expiresAt), trial: !!Number(c.is_trial), monthly: await isMonthly(cfg, s), credits: s.user.credits ?? null };
});

/** Conta mensal? Decide se dá para mexer em data sem descontar crédito, então não vale a resposta guardada de um login anterior. */
async function isMonthly(cfg, s) {
  const e = byToken.get(s.token);
  if (e && e.runs > 1) {
    const rows = await api(cfg, `/api/resellers?${new URLSearchParams({ owner_user: s.user.username, owner_id: String(s.user.id) })}`, { token: s.token }).then((r) => (r.ok ? r.json : null), () => null);
    const type = Array.isArray(rows) ? rows.find((r) => Number(r?.id) === Number(s.user.id))?.billing_type : null;
    if (typeof type === "string" && type) s.user = { ...s.user, billing_type: type };
    else await enterAgain(e, e.s.token, true); // o painel não disse: o login diz
  }
  return s.user.billing_type === "mensalista";
}

const planIds = (v) => {
  if (Array.isArray(v)) return v;
  const t = String(v ?? "").trim(); if (!t) return [];
  try { const j = JSON.parse(t); if (Array.isArray(j)) return j; } catch { /* "1,2" */ }
  return t.split(",").map((x) => x.trim()).filter(Boolean).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
};
/** O painel guarda "principal" como "vod_01", e a tela dele volta a enviar "principal" ao editar. */
const vodKey = (v) => (v === "vod_01" ? "principal" : String(v ?? ""));
/** A ficha como a tela do painel envia ao salvar; muda só o vencimento (e deixa de ser teste). */
const sheet = (c, user, exp) => ({
  id: c.id, name: c.name ?? "", username: c.username, password: c.password, connections: c.connections, whatsapp: c.whatsapp ?? "", expiresAt: neeyDate(exp),
  status: "active", package: c.package, price: c.price ?? 0, reseller_id: c.reseller_id ?? user.id, reseller_name: c.reseller_name ?? user.username,
  notes: c.notes ?? "", is_trial: 0,
  // Campos que a tela do painel também envia: devolvidos como estão, para o painel não zerar.
  ...Object.fromEntries(["custom_price", "vod_package", "restream_type", "is_restream", "allowed_ip", "stream_token"].filter((k) => c[k] !== undefined && c[k] !== null).map((k) => [k, k === "vod_package" ? vodKey(c[k]) : c[k]])),
  plan_ids: planIds(c.plan_ids), caller_user: user.username, is_special_admin: false, from_edit_modal: true, plan_months: Number(c.plan_months) || 1,
});

/**
 * Renova e devolve { status: renewed|failed|manual, until?, reason?, already? } (until em segundos, lido da lista do painel).
 * `paidUntil`: data paga no DeltaTV; `retry`: se a linha já chegou nela, não renova outra vez.
 */
export async function neeyRenew(cfg, { username, months, paidUntil = 0, retry = false, waits = [0, 2_000] }) {
  let sent = false;
  try {
    return await withSession(cfg, async (s) => {
      const before = await findClient(cfg, s, username);
      const had = neeyExpiry(before.expiresAt); const now = Math.floor(Date.now() / 1000);
      if (retry && had && paidUntil && had >= paidUntil - 3 * HALF_DAY) return { status: "renewed", until: had, already: true };
      const target = Math.max(paidUntil, addMonthsSec(Math.max(had || 0, now), months));
      const monthly = await isMonthly(cfg, s);
      const fresh = !!Number(before.is_trial) || !had || had <= now;
      if (!fresh && !monthly) return { status: "manual", reason: "Sua conta no painel é por crédito e este cliente ainda está em dia. Renove no painel, para o crédito ser descontado certo." };
      let current = before; let answer = null; let net = "";
      const post = async (path, body) => {
        sent = true;
        try { answer = await api(cfg, path, { method: "POST", token: s.token, body }); net = ""; } catch (e) { answer = null; net = e.message; }
        // A prova: a data na lista do painel, lida de novo. Vale até quando a resposta se perdeu no caminho.
        for (const w of waits) { if (w) await sleep(w); try { current = await findClient(cfg, s, username); } catch { continue; } if ((neeyExpiry(current.expiresAt) || 0) >= Math.max(had || 0, now) + HALF_DAY) break; }
      };
      if (fresh) await post("/api/activate_trial", { id: before.id, days: months * 30, caller_user: s.user.username, is_special_admin: false });
      const at = () => neeyExpiry(current.expiresAt) || 0;
      const refused = answer && !answer.ok;
      // Cliente em dia, ou a rota contou de hoje e ficou aquém da data paga.
      if (monthly && !refused && !net && at() < target - 3 * HALF_DAY) {
        if (!current.password || !current.package) return { status: "manual", reason: "O painel não devolveu a ficha completa do cliente. Renove no painel." };
        await post("/api/update_client", sheet(current, s.user, target));
      }
      if (at() >= Math.max(had || 0, now) + HALF_DAY) return { status: "renewed", until: at() };
      const said = answer?.said ? ` O painel disse: “${answer.said}”` : "";
      if (answer && !answer.ok) return { status: "failed", reason: `O painel recusou a renovação (HTTP ${answer.status}).${said}` };
      if (net) return { status: "manual", reason: `O painel não respondeu à renovação. Confira no painel antes de tentar de novo.` };
      return { status: "manual", reason: `O painel respondeu, mas o vencimento não mudou. Confira no painel antes de tentar de novo.${said}` };
    });
  } catch (e) {
    const reason = e instanceof AppError ? e.message : "Não foi possível falar com o painel.";
    return sent ? { status: "manual", reason: `${reason} Confira no painel antes de tentar de novo.` } : { status: "failed", reason, ...lineGone(e) };
  }
}

/* ------------------------------------------------------------------ cliente novo (não é teste) */

/** Pacotes fixos da tela do Neey (não há rota que os liste). Em outros painéis do mesmo sistema valem só os já usados. */
const NEEY_PACKAGES = ["COMPLETO S/ ADULTOS", "COMPLETO C/ ADULTOS"];
/**
 * Depois de salvar a ficha, a tela do painel aplica o pacote com update_package e o número do grupo de canais.
 * Só entram aqui os números VISTOS numa gravação da tela: um número errado poderia liberar canal adulto para quem não quer.
 */
const PACKAGE_BOUQUET = { "COMPLETO C/ ADULTOS": "[1]" };
const optionalGet = (cfg, s, path) => api(cfg, path, { token: s.token }).then((r) => (r.ok ? r.json : null), () => null); // complemento: se falhar, a tela segue sem ele

/** O que a tela oferece ao criar e editar: pacotes, grupos de filmes e séries (VOD) e o máximo de telas da conta. */
async function optionsOf(cfg, s, rows) {
  const [max, vod] = await Promise.all([optionalGet(cfg, s, "/api/clients/max_screens"), optionalGet(cfg, s, "/api/vod/bouquets")]);
  const vods = (Array.isArray(vod?.bouquets) ? vod.bouquets : []).filter((b) => b?.key).map((b) => ({ id: String(b.key), name: String(b.name || b.key).replace(/^[^\p{L}\d]+/u, "") }));
  return { packages: [...new Set([...packagesOf(rows), ...(cfg.type === "neey" ? NEEY_PACKAGES : [])])], vods, maxScreens: Number(max?.value) > 0 ? Number(max.value) : null };
}
function checkOptions(o, { packageName, vodPackage, connections }) {
  if (packageName !== undefined && o.packages.length && !o.packages.includes(packageName)) throw new AppError(422, "PANEL_BAD_PACKAGE", "Escolha um pacote da lista.");
  if (vodPackage && !o.vods.some((v) => v.id === vodPackage)) throw new AppError(422, "PANEL_BAD_VOD", "Escolha um grupo de filmes e séries da lista.");
  if (connections !== undefined && o.maxScreens && connections > o.maxScreens) throw new AppError(422, "PANEL_MAX_SCREENS", `Sua conta no painel permite até ${o.maxScreens} telas por cliente.`);
}
/**
 * Segunda chamada da tela do painel, só para cliente NOVO. Devolve um aviso quando não dá para garantir os canais; nunca desfaz o já salvo.
 * Pacote sem número conhecido (ex.: S/ ADULTOS): salva a ficha como a tela de edição faz. No painel, é o campo `package` dessa ficha
 * que troca entre com e sem adultos, nos dois sentidos. Sem aviso só se a gravação passou e a lista mostra o pacote pedido.
 */
async function applyPackage(cfg, s, c, name) {
  const id = String(c.id); const bouquet = PACKAGE_BOUQUET[name];
  const look = `Confira no painel se os canais do pacote “${name}” estão certos.`;
  if (!bouquet) {
    const saved = await api(cfg, "/api/update_client", { method: "POST", token: s.token, body: { ...sheet(c, s.user, 0), package: name, expiresAt: c.expiresAt } }).catch(() => null);
    const now = saved?.ok ? await findClient(cfg, s, c.username).catch(() => null) : null;
    return now?.package === name ? null : `O painel não confirmou o pacote. ${look}`;
  }
  const r = await api(cfg, "/api/update_package", { method: "POST", token: s.token, body: { id, package: name, bouquet } }).catch(() => null);
  return r?.ok ? null : `O painel não confirmou os canais do pacote. ${look}`;
}

const packagesOf = (rows) => {
  const n = new Map();
  for (const c of rows) if (!c?.deleted_at && c?.package) n.set(c.package, (n.get(c.package) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1]).map(([name]) => name);
};
export const neeyPackages = (cfg) => withSession(cfg, async (s) => optionsOf(cfg, s, await listClients(cfg, s)));

const digits = (n) => String(randomInt(1, 10)) + Array.from({ length: n - 1 }, () => randomInt(0, 10)).join("");

/**
 * Cria o cliente no painel: a mesma rota da edição, com um id novo. Um id repetido EDITARIA outro cliente, então id e usuário
 * são conferidos na lista antes. O cadastro é enviado uma vez só, e em seguida o pacote; só devolve sucesso se o cliente aparecer na lista depois.
 */
export async function neeyCreate(cfg, { name, phone = "", packageName, vodPackage = "", connections = 1, months = 1, priceCents = null, waits = [0, 2_000] }) {
  return withSession(cfg, async (s) => {
    if (!(await isMonthly(cfg, s))) throw new AppError(409, "PANEL_CREDIT_ACCOUNT", "Sua conta no painel é por crédito. Crie o cliente no painel, para o crédito ser descontado certo.");
    const rows = await listClients(cfg, s);
    const options = await optionsOf(cfg, s, rows);
    checkOptions(options, { packageName, vodPackage, connections });
    const vod = vodPackage || (!options.vods.length || options.vods.some((v) => v.id === "principal") ? "principal" : options.vods[0].id);
    const ids = new Set(rows.map((c) => String(c.id))); const users = new Set([...rows, ...((await listTrash(cfg, s)) || [])].map((c) => String(c.username)));
    let stamp = Date.now(); while (ids.has(`CLI-${stamp}`)) stamp += 1;
    let username = digits(12); while (users.has(username)) username = digits(12);
    const password = digits(12);
    const until = addMonthsSec(Math.floor(Date.now() / 1000), months);
    let answer = null;
    try {
      answer = await api(cfg, "/api/update_client", { method: "POST", token: s.token, body: {
        id: `CLI-${stamp}`, name, username, password, connections, whatsapp: phone || "", expiresAt: neeyDate(until).slice(0, 10), status: "active", package: packageName,
        custom_price: priceCents == null ? 0 : priceCents / 100, notes: "Criado pelo Revenda Pro", is_trial: 0, plan_ids: [], vod_package: vod,
        allowed_ip: "", is_restream: 0, restream_type: "all", stream_token: "", reseller_id: s.user.id, reseller_name: s.user.username, caller_user: s.user.username, is_special_admin: 0 } });
    } catch { /* a resposta se perdeu: a lista diz se criou */ }
    if (answer && !answer.ok) throw new AppError(502, "PANEL_CREATE_REFUSED", `O painel recusou o cadastro (HTTP ${answer.status}).${answer.said ? ` O painel disse: “${answer.said}”` : ""}`);
    for (const w of waits) {
      if (w) await sleep(w);
      const c = await findClient(cfg, s, username).catch(() => null);
      if (c) return { username, password: String(c.password || password), until: neeyExpiry(c.expiresAt) || until, warning: await applyPackage(cfg, s, c, packageName) };
    }
    throw new AppError(502, "PANEL_CREATE_UNCONFIRMED", `O painel não confirmou o cadastro. Antes de tentar de novo, procure “${name}” (usuário ${username}) no painel, para não criar duas vezes.`);
  });
}

/** Situação da conta da revenda e da licença do próprio painel. null quando o painel não informa. */
async function accountOf(cfg, s) {
  const [resellers, license] = await Promise.all([optionalGet(cfg, s, `/api/resellers?${new URLSearchParams({ owner_user: s.user.username, owner_id: String(s.user.id) })}`), optionalGet(cfg, s, "/api/license_status")]);
  const me = Array.isArray(resellers) ? resellers.find((r) => Number(r?.id) === Number(s.user.id)) : null;
  // Só o que interessa à revenda: e-mail, chave Pix e IP que vêm junto não saem daqui.
  return me ? { dueDate: /^\d{4}-\d\d-\d\d/.test(me.due_date || "") ? me.due_date.slice(0, 10) : null, monthly: me.billing_type === "mensalista", perClient: Number(me.price_per_active_client) || 0,
    active: Number(me.clients_count) || 0, credits: Number(me.credits) || 0, late: !!me.is_overdue, blocked: !!me.is_blocked || me.has_access === false,
    licenseUntil: Number(license?.expires_at) > 1e9 ? new Date(Number(license.expires_at) * 1000).toISOString() : null } : null;
}
/** Clientes e lixeira do painel (só leitura). Quem chama decide o que mostrar: aqui ainda vai a senha da linha. */
export const neeyClients = (cfg) => withSession(cfg, async (s) => {
  const [rows, trash, account] = await Promise.all([listClients(cfg, s), listTrash(cfg, s), accountOf(cfg, s)]);
  const options = await optionsOf(cfg, s, rows);
  const pick = (c) => ({ id: String(c.id), name: String(c.name ?? ""), username: String(c.username ?? ""), password: String(c.password ?? ""), phone: String(c.whatsapp ?? ""), until: neeyExpiry(c.expiresAt),
    trial: !!Number(c.is_trial), package: String(c.package ?? ""), screens: Number(c.connections) || 0, online: Number(c.online_conns) || 0, status: String(c.status ?? ""), price: Number(c.custom_price) || Number(c.price) || 0, notes: String(c.notes ?? ""), vod: vodKey(c.vod_package) });
  return { account, options, clients: rows.filter((c) => !c?.deleted_at).map(pick), trash: trash && trash.map((c) => ({ ...pick(c), daysLeft: Number(c.days_remaining) || 0 })) };
});

/**
 * Apaga um cliente: `purge` falso move para a lixeira (90 dias); verdadeiro apaga de vez, e SÓ quem já está na lixeira.
 * O id e o usuário têm de bater com a lista desta conta lida agora: tela antiga ou id trocado não apaga outro cliente.
 * Uma chamada só, conferida lendo as listas de novo.
 */
export const neeyDelete = (cfg, { id, username, purge = false }) => withSession(cfg, async (s) => {
  const read = () => (purge ? listTrash(cfg, s) : listClients(cfg, s));
  const has = (rows) => rows.some((c) => String(c?.id) === id && !(c?.deleted_at && !purge));
  const rows = await read();
  if (!rows) throw new AppError(502, "RENEW_PANEL_ANSWER", "Não consegui ler a lixeira do painel. Nada foi apagado.");
  if (!has(rows) || !rows.some((c) => String(c.id) === id && String(c.username) === username))
    throw new AppError(404, "PANEL_CLIENT_NOT_FOUND", `Este cliente não está mais ${purge ? "na lixeira" : "na lista"} do painel. Atualize a lista.`);
  let answer = null;
  try {
    answer = purge ? await api(cfg, "/api/clients/trash/permanent_delete", { method: "POST", token: s.token, body: { id } })
      : await api(cfg, "/api/delete_client", { method: "POST", token: s.token, body: { id, permanent: false, caller_user: s.user.username, is_special_admin: false } });
  } catch { /* a resposta se perdeu: a lista diz se apagou */ }
  if (answer && !answer.ok) throw new AppError(502, "PANEL_DELETE_REFUSED", `O painel recusou (HTTP ${answer.status}).${answer.said ? ` O painel disse: “${answer.said}”` : ""}`);
  const after = await Promise.resolve(read()).catch(() => null);
  if (!after || has(after)) throw new AppError(502, "PANEL_DELETE_UNCONFIRMED", "O painel não confirmou a exclusão. Atualize a lista e confira antes de tentar de novo.");
  return { ok: true };
});

/**
 * Esvazia a lixeira DESTA conta numa chamada só. O reseller_id vem do login, nunca do navegador, e sem ele nada é enviado.
 * `ids` é o que a revenda viu na tela: se a lixeira mudou desde então (caiu mais alguém lá), nada é apagado.
 */
export const neeyEmptyTrash = (cfg, ids) => withSession(cfg, async (s) => {
  const rows = await listTrash(cfg, s);
  if (!rows) throw new AppError(502, "RENEW_PANEL_ANSWER", "Não consegui ler a lixeira do painel. Nada foi apagado.");
  const seen = new Set(ids);
  if (rows.length !== seen.size || rows.some((c) => !seen.has(String(c?.id)))) throw new AppError(409, "PANEL_TRASH_CHANGED", "A lixeira mudou desde que você abriu a tela. Nada foi apagado: atualize a lista e confira.");
  const own = Number(s.user.id);
  if (!Number.isInteger(own) || own <= 0 || rows.some((c) => Number(c.reseller_id) !== own)) throw new AppError(409, "PANEL_TRASH_MIXED", "A lixeira tem clientes que não são desta conta. Apague um por um.");
  let answer = null;
  try { answer = await api(cfg, "/api/clients/trash/permanent_delete", { method: "POST", token: s.token, body: { empty_trash: true, reseller_id: own } }); } catch { /* a lista diz se apagou */ }
  if (answer && !answer.ok) throw new AppError(502, "PANEL_DELETE_REFUSED", `O painel recusou (HTTP ${answer.status}).${answer.said ? ` O painel disse: “${answer.said}”` : ""}`);
  const after = await listTrash(cfg, s);
  const left = after?.filter((c) => seen.has(String(c?.id))).length;
  if (!after || left) throw new AppError(502, "PANEL_DELETE_UNCONFIRMED", `O painel não confirmou a limpeza${left ? `: ${left} ainda na lixeira` : ""}. Atualize a lista e confira.`);
  return { ok: true, deleted: rows.length, items: rows.map((c) => ({ id: String(c.id), username: String(c.username ?? "") })) };
});

/**
 * Edita um cliente. `patch` traz só o que a revenda mudou: { name, phone, packageName, connections, until "AAAA-MM-DD", priceCents, notes, vodPackage }.
 * O resto vai como está no painel AGORA (inclusive teste e situação), porque a rota grava a ficha inteira.
 */
export const neeyUpdate = (cfg, { id, username, patch, waits = [0, 2_000] }) => withSession(cfg, async (s) => {
  const rows = await listClients(cfg, s);
  const c = rows.find((x) => !x?.deleted_at && String(x?.id) === id && String(x?.username) === username);
  if (!c) throw new AppError(404, "PANEL_CLIENT_NOT_FOUND", "Este cliente não está mais na lista do painel. Atualize a lista.");
  if (!c.password || !c.package) throw new AppError(502, "RENEW_PANEL_ANSWER", "O painel não devolveu a ficha completa do cliente. Edite no painel.");
  if (["packageName", "connections", "until"].some((k) => patch[k] !== undefined) && !(await isMonthly(cfg, s)))
    throw new AppError(409, "PANEL_CREDIT_ACCOUNT", "Sua conta no painel é por crédito. Mude pacote, telas e vencimento no painel, para o crédito ser descontado certo.");
  if (["packageName", "vodPackage", "connections"].some((k) => patch[k] !== undefined)) checkOptions(await optionsOf(cfg, s, rows), patch);
  const body = { ...sheet(c, s.user, 0), expiresAt: patch.until ? `${patch.until} 23:59:59` : c.expiresAt, status: c.status ?? "active", is_trial: Number(c.is_trial) || 0,
    ...(patch.name !== undefined ? { name: patch.name } : {}), ...(patch.phone !== undefined ? { whatsapp: patch.phone } : {}), ...(patch.packageName !== undefined ? { package: patch.packageName } : {}),
    ...(patch.connections !== undefined ? { connections: patch.connections } : {}), ...(patch.priceCents !== undefined ? { custom_price: patch.priceCents / 100 } : {}), ...(patch.notes !== undefined ? { notes: patch.notes } : {}), ...(patch.vodPackage ? { vod_package: patch.vodPackage } : {}) };
  let answer = null;
  try { answer = await api(cfg, "/api/update_client", { method: "POST", token: s.token, body }); } catch { /* a lista diz se gravou */ }
  if (answer && !answer.ok) throw new AppError(502, "PANEL_UPDATE_REFUSED", `O painel recusou a edição (HTTP ${answer.status}).${answer.said ? ` O painel disse: “${answer.said}”` : ""}`);
  // Telefone, valor e observação ficam de fora da conferência: o painel pode guardar em outro formato.
  const saved = (x) => (patch.name === undefined || String(x.name).trim() === patch.name) && (patch.packageName === undefined || x.package === patch.packageName)
    && (!patch.vodPackage || vodKey(x.vod_package) === vodKey(patch.vodPackage)) && (patch.connections === undefined || Number(x.connections) === patch.connections) && (!patch.until || String(x.expiresAt).slice(0, 10) === patch.until);
  for (const w of waits) {
    if (w) await sleep(w);
    const now = await findClient(cfg, s, username).catch(() => null);
    if (now && saved(now)) return { until: neeyExpiry(now.expiresAt) }; // ao editar, a tela do painel não chama update_package: salvar a ficha já troca o pacote
  }
  throw new AppError(502, "PANEL_UPDATE_UNCONFIRMED", "O painel não confirmou a edição. Atualize a lista e confira antes de tentar de novo.");
});

/** Confere o login e conta os clientes. Não muda nada. */
export const neeyCheck = (cfg) => withSession(cfg, async (s) => {
  const [rows, account] = await Promise.all([listClients(cfg, s), accountOf(cfg, s)]);
  return { ok: true, monthly: s.user.billing_type === "mensalista", credits: s.user.credits ?? null, ...account, clients: rows.filter((c) => !c?.deleted_at).length };
});

/** Usuário, senha e o DNS que o painel deu a ESTE cliente (o Neey alterna entre vários endereços). */
export const neeyAccess = (cfg, { id, username }) => withSession(cfg, async (s) => {
  const c = (await listClients(cfg, s)).find((x) => !x?.deleted_at && String(x?.id) === id && String(x?.username) === username);
  if (!c) throw new AppError(404, "PANEL_CLIENT_NOT_FOUND", "Este cliente não está mais na lista do painel. Atualize a lista.");
  const dns = await optionalGet(cfg, s, `/api/client_dns?${new URLSearchParams({ username })}`);
  return { username, password: String(c.password ?? ""), dns: String(dns?.domain || c.dns_domain || "") || null };
});

/** DNS do painel: [{ host, name, isDefault }]. Só nomes de servidor válidos; o resto da resposta não sai daqui. */
export const neeyDomains = (cfg) => withSession(cfg, async (s) => {
  const r = await api(cfg, "/api/system/domains", { token: s.token });
  if (!r.ok || !Array.isArray(r.json.dns_domains)) throw new AppError(502, "RENEW_PANEL_ANSWER", "O painel não informou os DNS dele.");
  const seen = new Set();
  return r.json.dns_domains.map((d) => ({ host: String(d?.domain || "").trim().toLowerCase(), name: String(d?.name || "").trim().slice(0, 60), isDefault: !!d?.is_default }))
    .filter((d) => /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(d.host) && !seen.has(d.host) && seen.add(d.host)).slice(0, 50);
});
