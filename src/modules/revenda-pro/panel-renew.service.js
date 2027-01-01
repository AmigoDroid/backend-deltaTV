/*
 * Renovação da linha do cliente no painel IPTV, chamada quando o Pix da renovação é pago (WhatsApp, TV e "Cobrar na TV").
 *
 * Como sabemos que renovou: a conta do cliente informa o próprio vencimento no servidor (player_api.php → exp_date). Lemos
 * antes e depois da chamada. Se a data avançou, renovou — em qualquer painel e qualquer que seja o texto da resposta.
 *
 * Regra de ouro: renovar gasta crédito. Uma chamada por pagamento, sem repetição automática; na dúvida a revenda é avisada
 * para conferir. "Tentar de novo" primeiro olha se a linha já está renovada.
 * Endereços, tokens e senhas ficam cifrados e nunca voltam ao navegador nem entram nas mensagens de erro.
 */
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { decryptSecret } from "../../shared/crypto.js";
import { xtreamApiUrl } from "../provider-monitor/url-utils.js";
import { chatbotIdentity, fill, form, mask, request, withIdentity } from "./trial-generator.service.js";
import { neeyLookup, neeyRenew } from "./panel-neey.js";
import { deadpoolLookup, deadpoolRenew } from "./panel-deadpool.js";
import { xuiLookup, xuiRenew } from "./panel-xui.js";
import { sigmaLookup, sigmaRenew } from "./panel-sigma-named.js";
import { addMonthsSec, byPanelApi, byDeadpool, byLogin, bySigma, lineGone, siteOf, sleep } from "./panel-renew.util.js";
import { panelById, panelOfDns } from "./iptv-panel.service.js";
import { readRenewAnswer } from "./panel-renew.types.js";
import { queuePaid } from "./sigma-fila.service.js";

const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const HALF_DAY = 43_200;
// Xtream UI e Activation Panel dizem em texto que a linha não existe.
const NOT_THERE = /not[ _]exists?|not[ _]found|does(n.t| not) exist|n[ãa]o (foi )?(existe|encontrad)|inexistente/i;
const VERIFY_WAITS = () => (process.env.NODE_ENV === "test" ? [0, 20] : [0, 2_500, 6_000]);
const brDay = (sec) => new Date(sec * 1000).toLocaleDateString("pt-BR", { timeZone: "America/Fortaleza" });
const isoDay = (sec) => new Date(sec * 1000).toLocaleDateString("en-CA", { timeZone: "America/Fortaleza" });

/** Vencimento atual da linha no servidor IPTV, em segundos (null = não deu para ler ou a linha não vence). */
export const lineExpiry = async (baseUrl, username, password) => (await lineInfo(baseUrl, username, password))?.until ?? null;
/** Pergunta ao servidor pela linha: state 'ok' (com os dados), 'recusada' (respondeu que não aceita o usuário) ou 'fora' (não respondeu direito). */
export async function lineProbe(baseUrl, username, password) {
  if (!baseUrl || !username || !password) return { state: "fora" };
  try {
    const u = xtreamApiUrl(baseUrl);
    u.search = form({ username, password });
    const res = await request({ method: "GET", url: u.href, timeoutMs: 8_000 });
    const i = JSON.parse(res.text)?.user_info;
    if (!i) return { state: "fora" };
    if (Number(i.auth) === 0) return { state: "recusada" };
    const exp = Number(i.exp_date);
    return { state: "ok", until: Number.isFinite(exp) && exp > 1e9 ? exp : null, screens: Number(i.max_connections) || 0, online: Number(i.active_cons) || 0, trial: Number(i.is_trial) === 1, blocked: /disabled|banned/i.test(String(i.status || "")) };
  } catch { return { state: "fora" }; }
}
/** O que o servidor informa sobre a linha: { until, screens, online, trial, blocked }, ou null se não deu para ler. */
export async function lineInfo(baseUrl, username, password) {
  const { state, ...info } = await lineProbe(baseUrl, username, password);
  return state === "ok" ? info : null;
}

const joinPath = (url, path) => { const u = new URL(url); u.search = ""; u.hash = ""; return `${u.href.replace(/\/+$/, "")}${path}`; };
const json = (obj) => ({ headers: { "content-type": "application/json" }, body: JSON.stringify(obj) });

/** Monta a chamada de cada painel: { method, url, headers, body }. Neey e XUI têm fluxo próprio, com conferência no painel. */
function buildCall(cfg, v) {
  const pkg = cfg.packages?.[v.months] || "";
  if (cfg.type === "sigma" && !pkg) throw new AppError(422, "RENEW_NO_PACKAGE", `Falta o ID do pacote de ${v.months === 1 ? "1 mês" : `${v.months} meses`} na renovação deste DNS.`);
  switch (cfg.type) {
    case "xtream":
      return { method: "POST", url: joinPath(cfg.url, "/api.php?action=user&sub=edit"), headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form({ username: v.username, password: v.password, "user_data[exp_date]": v.exp, "user_data[is_trial]": 0 }) };
    case "sigma": {
      const url = /\/customer\/renew\/?$/i.test(new URL(cfg.url).pathname) ? cfg.url : joinPath(new URL(cfg.url).origin, "/api/webhook/customer/renew");
      const c = json({ userId: cfg.userId, username: v.username, packageId: pkg });
      return { method: "POST", url, headers: { ...c.headers, accept: "application/json", authorization: `Bearer ${cfg.apiKey.replace(/^Bearer\s+/i, "")}` }, body: c.body };
    }
    case "client_api":
      return { method: "POST", url: joinPath(cfg.url, `/renew_client/${encodeURIComponent(cfg.apiKey)}`), ...json({ secret: cfg.secret, username: v.username, month: v.months }) };
    case "activation": {
      const u = new URL(cfg.url);
      u.search = form({ action: "renew", type: "m3u", username: v.username, password: v.password, sub: v.months, api_key: cfg.apiKey });
      return { method: "GET", url: u.href };
    }
    case "chatbot": {
      const vars = { ...v, months: String(v.months), days: String(v.months * 30), exp: String(v.exp), package: pkg };
      const who = chatbotIdentity({ phone: v.phone, mac: v.mac, name: v.name });
      const u = new URL(withIdentity(fill(cfg.url, vars, true), who));
      // Os nomes que os chatbots de painel costumam ler. O que a revenda já pôs no link tem preferência.
      for (const [k, x] of Object.entries({ username: v.username, usuario: v.username, months: v.months, meses: v.months })) if (!u.searchParams.has(k)) u.searchParams.set(k, String(x));
      const message = fill(cfg.message || "renovar {username} {months}", vars, false);
      if (cfg.method === "GET") return { method: "GET", url: u.href };
      return { method: "POST", url: u.href, ...json({ ...who, username: v.username, usuario: v.username, months: v.months, meses: v.months, message,
        appPackageName: "tkstudio.autoresponderforwa", messengerPackageName: "com.whatsapp",
        query: { sender: who.phone || v.username, message, isGroup: false, groupParticipant: "", ruleId: 1, isTestMessage: false } }) };
    }
    case "custom": {
      const vars = { ...v, months: String(v.months), days: String(v.months * 30), exp: String(v.exp), package: pkg, name: v.name || "" };
      let headers = {};
      if (cfg.headers) { try { headers = JSON.parse(fill(cfg.headers, vars, false)); } catch { throw new AppError(422, "RENEW_BAD_HEADERS", "Os cabeçalhos da renovação são inválidos."); } }
      const method = (cfg.method || (cfg.body ? "POST" : "GET")).toUpperCase();
      let body = null;
      if (method !== "GET" && cfg.body) {
        body = fill(cfg.body, vars, false);
        if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) headers["content-type"] = /^\s*[{[]/.test(body) ? "application/json" : "application/x-www-form-urlencoded";
      }
      return { method, url: fill(cfg.url, vars, true), headers, body };
    }
    default: throw new AppError(422, "RENEW_BAD_TYPE", "Tipo de renovação inválido.");
  }
}

export const providerUrl = async (partnerId, providerId) =>
  (await q(`SELECT base_url AS "baseUrl" FROM partner_providers WHERE id = :providerId AND partner_id = :partnerId`, { providerId, partnerId }))[0]?.baseUrl || null;
const manual = (reason) => ({ status: "manual", reason });
const failed = (reason, extra = {}) => ({ status: "failed", reason, ...extra });
const running = new Set(); // uma renovação por linha de cada vez (clique duplo, dois pagamentos juntos)

/**
 * Renova a linha. Devolve { status, reason?, panelUntil? }:
 *   renewed = renovada; failed = o painel recusou; manual = sem configuração, ou não deu para confirmar (a revenda confere).
 * `retry`: segunda tentativa do mesmo pagamento — se a linha já alcançou o vencimento pago, não chama o painel de novo.
 */
export async function renewLine(partnerId, providerId, line) {
  if (!providerId || !line.username) return manual("Sem usuário da lista ligado a este cliente.");
  let panel;
  try { panel = await panelOfDns(partnerId, providerId); } catch (e) { return manual(e instanceof AppError ? e.message : "Não consegui ler o painel deste DNS."); }
  if (!panel) { const queued = await queuePaid(partnerId, providerId, { ...line, readBase: async () => lineExpiry(await providerUrl(partnerId, providerId), line.username, line.password) }); if (queued) return queued; } // Sigma residencial: entra na fila de pagos
  if (!panel) return manual("A renovação no painel IPTV não está configurada neste DNS.");
  return renewOnPanel(partnerId, panel, providerId, line);
}

/** Renova num painel já carregado. `providerId` (o DNS da linha) serve para conferir o vencimento no servidor. */
export async function renewOnPanel(partnerId, { id: panelId, cfg }, providerId, { username, password = "", months, packageId = "", until, mac = "", phone = "", name = "", retry = false, renewalId = "" }) {
  const key = `${panelId || providerId}|${username.toLowerCase()}`;
  if (running.has(key)) return manual("Já havia uma renovação desta linha em andamento. Confira no painel IPTV.");
  running.add(key);
  try {
    if (byLogin(cfg) || byDeadpool(cfg) || cfg.type === "xui" || bySigma(cfg)) { // informam a lista e o vencimento: a conferência é feita no próprio painel
      const r = await (byLogin(cfg) ? neeyRenew : byDeadpool(cfg) ? deadpoolRenew : bySigma(cfg) ? sigmaRenew : xuiRenew)(cfg, { username, months, retry, packageId, ...(byPanelApi(cfg) && renewalId ? { key: `${renewalId}|${panelId}|${username}` } : {}), paidUntil: until ? Math.floor(new Date(`${until}T23:59:59-03:00`).getTime() / 1000) : 0, ...(process.env.NODE_ENV === "test" ? { waits: [0] } : {}) });
      if (r.status === "renewed") return { status: "renewed", panelUntil: isoDay(r.until), verified: true, ...(r.already ? { already: true } : {}) };
      return { status: r.status, reason: mask(r.reason, [password, cfg.apiKey, cfg.secret]), ...(r.gone ? { gone: true, was: r.was } : {}) };
    }
    const base = await providerUrl(partnerId, providerId);
    const before = await lineExpiry(base, username, password);
    const paidUntil = until ? Math.floor(new Date(`${until}T23:59:59-03:00`).getTime() / 1000) : 0;
    if (retry && before && paidUntil && before >= paidUntil - 3 * HALF_DAY) return { status: "renewed", panelUntil: isoDay(before), already: true };
    const now = Math.floor(Date.now() / 1000);
    // Painéis que recebem a data: nunca encurta uma linha que já ia mais longe que o cadastro do DeltaTV.
    const exp = Math.max(paidUntil, before && before > now ? addMonthsSec(before, months) : 0) || addMonthsSec(now, months);
    let call;
    try { call = buildCall(cfg, { username, password, months, exp, mac, phone, name }); }
    catch (e) { return e.code === "RENEW_NO_PACKAGE" ? manual(e.message) : failed(e instanceof AppError ? e.message : "Não consegui montar a renovação. Confira o endereço."); }
    let res = null; let ans;
    try { res = await request(call, 0); ans = res.status >= 300 && res.status < 400 ? { answer: "no", said: "o endereço redirecionou para outra página" } : readRenewAnswer(res, username); }
    catch (e) { ans = { answer: "unclear", said: "", net: e.message }; }

    // A prova: o vencimento da linha avançou no servidor.
    let after = null;
    if (before) {
      for (const wait of ans.answer === "no" ? [0] : VERIFY_WAITS()) {
        if (wait) await sleep(wait);
        after = await lineExpiry(base, username, password);
        if (after && after >= before + HALF_DAY) return { status: "renewed", panelUntil: isoDay(after), verified: true };
      }
    }
    const said = ans.said ? ` O painel disse: “${mask(ans.said, [password, cfg.apiKey, cfg.secret])}”` : "";
    if (ans.wrongLink) return failed(`Link errado: ${ans.said}. Use o link de renovação, não o de teste.`);
    if (ans.answer === "no") return failed(`O painel recusou a renovação${res ? ` (HTTP ${res.status})` : ""}.${said}`, !before && res?.status < 500 && ["xtream", "activation"].includes(cfg.type) && NOT_THERE.test(`${ans.said} ${res.text}`) ? { gone: true } : {});
    if (ans.net) return manual(`O painel não respondeu (${ans.net}) Confira no painel antes de tentar de novo.`);
    if (before && after) return manual(`O painel respondeu, mas o vencimento no servidor continua ${brDay(after)}. Confira no painel antes de tentar de novo.${said}`);
    if (ans.answer === "yes") return { status: "renewed", verified: false };
    return manual(`O painel respondeu sem confirmar a renovação. Confira no painel.${said}`);
  } finally { running.delete(key); }
}

/* ------------------------------------------------------------------ prévia e teste (painel da revenda) */

/** Senha da linha, se alguma TV desta revenda, num DNS deste painel, usa esse usuário. */
async function accountOf(partnerId, dns, username) {
  if (!dns.length) return null;
  const rows = await q(`SELECT credentials_enc AS enc, trim(mac) AS mac, provider_id AS "providerId" FROM activations WHERE partner_id = :partnerId AND provider_id IN (:ids) AND status <> 'revoked' AND credentials_enc IS NOT NULL`,
    { partnerId, ids: dns.map((d) => d.id) });
  for (const r of rows) {
    try { const c = JSON.parse(decryptSecret(r.enc)); if (String(c.username).toLowerCase() === username.toLowerCase()) return { username: c.username, password: c.password || "", mac: r.mac, providerId: r.providerId }; } catch { /* */ }
  }
  return null;
}

/** O painel consegue transformar este usuário de teste em oficial? Só consulta. { ok, reason? } */
export async function canConvert(partnerId, providerId, { username, months }) {
  try {
    const panel = providerId ? await panelOfDns(partnerId, providerId) : null;
    if (!panel) return { ok: false, reason: "o DNS dele não está em nenhum painel" };
    const { cfg } = panel;
    if (byDeadpool(cfg)) await deadpoolLookup(cfg, username);
    else if (byLogin(cfg)) await neeyLookup(cfg, username);
    else if (bySigma(cfg)) await sigmaLookup(cfg, { username, months });
    else if (cfg.type === "xui") await xuiLookup(cfg, { username, months });
    return { ok: true };
  } catch (e) { return { ok: false, ...lineGone(e), reason: e instanceof AppError ? e.message : "não consegui falar com o painel IPTV" }; }
}

/** Mostra o que seria enviado, sem chamar a renovação (não gasta crédito). */
export async function previewRenewal(partnerId, panelId, { username, months }) {
  const { cfg, dns } = await panelById(partnerId, panelId);
  const acc = await accountOf(partnerId, dns, username);
  if (byDeadpool(cfg)) {
    const { until } = await deadpoolLookup(cfg, username);
    return { method: "POST", host: new URL(cfg.url).host, body: "", known: !!acc, currentUntil: until ? isoDay(until) : null, login: true, trial: false };
  }
  if (byLogin(cfg)) {
    const c = await neeyLookup(cfg, username);
    return { method: "POST", host: new URL(cfg.url).host, body: "", known: !!acc, currentUntil: c.until ? isoDay(c.until) : null, login: true, trial: c.trial, monthly: c.monthly, credits: c.credits };
  }
  if (cfg.type === "xui" || bySigma(cfg)) {
    const c = await (bySigma(cfg) ? sigmaLookup : xuiLookup)(cfg, { username, months });
    return { method: "POST", host: new URL(siteOf(cfg)).host, body: c.plan, known: !!acc, currentUntil: c.until ? isoDay(c.until) : null, login: true, trial: c.trial };
  }
  const current = acc ? await lineExpiry(await providerUrl(partnerId, acc.providerId), acc.username, acc.password) : null;
  const now = Math.floor(Date.now() / 1000);
  const call = buildCall(cfg, { username, password: acc?.password || "", months, exp: addMonthsSec(Math.max(current || 0, now), months), mac: acc?.mac || "", phone: "", name: "" });
  const u = new URL(call.url);
  const hide = (t) => { let s = String(t ?? ""); for (const x of [acc?.password, cfg.apiKey, cfg.secret]) if (x) for (const y of [x, encodeURIComponent(x)]) s = s.split(y).join("••••"); return mask(s); };
  return { method: call.method, host: u.host, body: call.body ? hide(call.body) : "", known: !!acc, currentUntil: current ? isoDay(current) : null };
}

/** Renova DE VERDADE uma linha escolhida, para validar a configuração. Gasta crédito: a tela pede confirmação. */
export async function testRenewal(partnerId, panelId, { username, months }, actor) {
  const panel = await panelById(partnerId, panelId);
  const acc = await accountOf(partnerId, panel.dns, username);
  if (!acc) throw new AppError(404, "RENEW_ACCOUNT_NOT_FOUND", "Nenhuma TV sua nos DNS deste painel usa esse usuário. Escolha um usuário de um cliente seu.");
  const r = await renewOnPanel(partnerId, panel, acc.providerId, { username: acc.username, password: acc.password, months, until: null, mac: acc.mac });
  await audit({ actor, action: "panel_renewal.test", entityType: "iptv_panel", entityId: panelId, metadata: { username: acc.username, months, status: r.status, verified: !!r.verified } });
  return r;
}
