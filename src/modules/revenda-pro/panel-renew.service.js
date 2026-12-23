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
import { decryptSecret, encryptSecret } from "../../shared/crypto.js";
import { assertPublicUrl } from "../../shared/ssrf.js";
import { xtreamApiUrl } from "../provider-monitor/url-utils.js";
import { chatbotIdentity, fill, form, loadGenerator, mask, request, withIdentity } from "./trial-generator.service.js";
import { neeyLookup, neeyRenew } from "./panel-neey.js";
import { addMonthsSec, sleep } from "./panel-renew.util.js";
import { mergeRenewConfig, readRenewAnswer, renewConfigOf, renewView } from "./panel-renew.types.js";

const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const HALF_DAY = 43_200;
const VERIFY_WAITS = () => (process.env.NODE_ENV === "test" ? [0, 20] : [0, 2_500, 6_000]);
const brDay = (sec) => new Date(sec * 1000).toLocaleDateString("pt-BR", { timeZone: "America/Fortaleza" });
const isoDay = (sec) => new Date(sec * 1000).toLocaleDateString("en-CA", { timeZone: "America/Fortaleza" });

/** Vencimento atual da linha no servidor IPTV, em segundos (null = não deu para ler ou a linha não vence). */
export async function lineExpiry(baseUrl, username, password) {
  if (!baseUrl || !username || !password) return null;
  try {
    const u = xtreamApiUrl(baseUrl);
    u.search = form({ username, password });
    const res = await request({ method: "GET", url: u.href, timeoutMs: 8_000 });
    const exp = Number(JSON.parse(res.text)?.user_info?.exp_date);
    return Number.isFinite(exp) && exp > 1e9 ? exp : null;
  } catch { return null; }
}

const joinPath = (url, path) => { const u = new URL(url); u.search = ""; u.hash = ""; return `${u.href.replace(/\/+$/, "")}${path}`; };
const json = (obj) => ({ headers: { "content-type": "application/json" }, body: JSON.stringify(obj) });

/** O XUI edita pela numeração interna: acha o id da linha pelo usuário (comparação exata). */
async function xuiLineId(cfg, username) {
  const size = 1000;
  for (let start = 0; start < 50_000; start += size) {
    const u = new URL(cfg.url.endsWith("/") ? cfg.url : `${cfg.url}/`);
    u.search = form({ api_key: cfg.apiKey, action: "get_lines", start, limit: size, length: size, "search[value]": username });
    const res = await request({ method: "GET", url: u.href, maxBody: 12 * 1024 * 1024 });
    let j = null; try { j = JSON.parse(res.text); } catch { /* */ }
    if (!j) throw new AppError(502, "RENEW_PANEL_ANSWER", "O XUI não respondeu como API. Confira o endereço e o código de acesso.");
    if (j.status && j.status !== "STATUS_SUCCESS") throw new AppError(502, "RENEW_PANEL_REFUSED", `O XUI recusou a consulta (${String(j.status).slice(0, 60)}).`);
    const rows = Array.isArray(j.data) ? j.data : Object.values(j.data || {});
    const hit = rows.find((r) => String(r?.username ?? "").toLowerCase() === username.toLowerCase());
    if (hit?.id) return String(hit.id);
    if (rows.length < size) break;
  }
  throw new AppError(404, "RENEW_LINE_NOT_FOUND", `O XUI não encontrou a linha ${username}.`);
}

/** Monta a chamada de cada painel: { method, url, headers, body }. Só o XUI consulta o painel antes (para achar o id). */
async function buildCall(cfg, v, { lookup = true } = {}) {
  const pkg = cfg.packages?.[v.months] || "";
  if (cfg.type === "sigma" && !pkg) throw new AppError(422, "RENEW_NO_PACKAGE", `Falta o ID do pacote de ${v.months === 1 ? "1 mês" : `${v.months} meses`} na renovação deste DNS.`);
  switch (cfg.type) {
    case "xui": {
      const u = new URL(cfg.url.endsWith("/") ? cfg.url : `${cfg.url}/`);
      const id = lookup ? await xuiLineId(cfg, v.username) : "ID-DA-LINHA";
      u.search = form({ api_key: cfg.apiKey, action: "edit_line", id });
      return { method: "POST", url: u.href, headers: { "content-type": "application/x-www-form-urlencoded" }, body: form(pkg ? { id, package: pkg } : { id, exp_date: v.exp }) };
    }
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

const providerUrl = async (partnerId, providerId) =>
  (await q(`SELECT base_url AS "baseUrl" FROM partner_providers WHERE id = :providerId AND partner_id = :partnerId`, { providerId, partnerId }))[0]?.baseUrl || null;
const manual = (reason) => ({ status: "manual", reason });
const failed = (reason, extra = {}) => ({ status: "failed", reason, ...extra });
const running = new Set(); // uma renovação por linha de cada vez (clique duplo, dois pagamentos juntos)

/**
 * Renova a linha. Devolve { status, reason?, panelUntil? }:
 *   renewed = renovada; failed = o painel recusou; manual = sem configuração, ou não deu para confirmar (a revenda confere).
 * `retry`: segunda tentativa do mesmo pagamento — se a linha já alcançou o vencimento pago, não chama o painel de novo.
 */
export async function renewLine(partnerId, providerId, { username, password = "", months, until, mac = "", phone = "", name = "", retry = false }) {
  if (!providerId || !username) return manual("Sem usuário da lista ligado a este cliente.");
  let gen;
  try { gen = await loadGenerator(partnerId, providerId); } catch { return manual("A renovação no painel IPTV não está configurada neste DNS."); }
  const cfg = renewConfigOf(gen.cfg);
  if (!cfg) return manual("A renovação no painel IPTV não está configurada neste DNS.");
  const key = `${providerId}|${username.toLowerCase()}`;
  if (running.has(key)) return manual("Já havia uma renovação desta linha em andamento. Confira no painel IPTV.");
  running.add(key);
  try {
    if (cfg.type === "neey") { // tem login e lista próprios: a conferência é feita no próprio painel
      const r = await neeyRenew(cfg, { username, months, retry, paidUntil: until ? Math.floor(new Date(`${until}T23:59:59-03:00`).getTime() / 1000) : 0, ...(process.env.NODE_ENV === "test" ? { waits: [0] } : {}) });
      if (r.status === "renewed") return { status: "renewed", panelUntil: isoDay(r.until), verified: true, ...(r.already ? { already: true } : {}) };
      return { status: r.status, reason: mask(r.reason, [password, cfg.apiKey]) };
    }
    const base = await providerUrl(partnerId, providerId);
    const before = await lineExpiry(base, username, password);
    const paidUntil = until ? Math.floor(new Date(`${until}T23:59:59-03:00`).getTime() / 1000) : 0;
    if (retry && before && paidUntil && before >= paidUntil - 3 * HALF_DAY) return { status: "renewed", panelUntil: isoDay(before), already: true };
    const now = Math.floor(Date.now() / 1000);
    // Painéis que recebem a data: nunca encurta uma linha que já ia mais longe que o cadastro do DeltaTV.
    const exp = Math.max(paidUntil, before && before > now ? addMonthsSec(before, months) : 0) || addMonthsSec(now, months);
    let call;
    try { call = await buildCall(cfg, { username, password, months, exp, mac, phone, name }); }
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
    if (ans.answer === "no") return failed(`O painel recusou a renovação${res ? ` (HTTP ${res.status})` : ""}.${said}`);
    if (ans.net) return manual(`O painel não respondeu (${ans.net}) Confira no painel antes de tentar de novo.`);
    if (before && after) return manual(`O painel respondeu, mas o vencimento no servidor continua ${brDay(after)}. Confira no painel antes de tentar de novo.${said}`);
    if (ans.answer === "yes") return { status: "renewed", verified: false };
    return manual(`O painel respondeu sem confirmar a renovação. Confira no painel.${said}`);
  } finally { running.delete(key); }
}

/* ------------------------------------------------------------------ configuração e teste (painel da revenda) */

async function rowOf(partnerId, providerId) {
  const [p] = await q(`SELECT id, name FROM partner_providers WHERE id = :providerId AND partner_id = :partnerId AND deleted_at IS NULL`, { providerId, partnerId });
  if (!p) throw new AppError(404, "NOT_FOUND", "DNS não encontrado.");
  const [g] = await q(`SELECT id, panel_type AS "panelType", config_enc AS enc FROM trial_generators WHERE provider_id = :providerId AND partner_id = :partnerId`, { providerId, partnerId });
  let cfg = {};
  if (g) { try { cfg = JSON.parse(decryptSecret(g.enc)); } catch { /* chave trocada: começa de novo */ } }
  return { g, cfg };
}

export async function saveRenewal(partnerId, providerId, input, actor) {
  const { g, cfg } = await rowOf(partnerId, providerId);
  const out = mergeRenewConfig(input, renewConfigOf(cfg), cfg, g?.panelType);
  if (out.error) throw new AppError(422, "RENEW_CONFIG_INVALID", out.error);
  await assertPublicUrl(out.cfg.url.replace(/\{[a-z]+\}/g, "x"));
  const next = { ...cfg, url: cfg.url || "", renew: out.cfg };
  for (const k of ["renewUrl", "renewMethod", "renewBody", "renewHeaders"]) delete next[k];
  await writeCfg(partnerId, providerId, g, next);
  await audit({ actor, action: "panel_renewal.save", entityType: "partner_provider", entityId: providerId, metadata: { type: out.cfg.type, host: renewView(next).host } });
  return renewView(next);
}
export async function removeRenewal(partnerId, providerId, actor) {
  const { g, cfg } = await rowOf(partnerId, providerId);
  if (!g) return { configured: false };
  const next = { ...cfg };
  for (const k of ["renew", "renewUrl", "renewMethod", "renewBody", "renewHeaders"]) delete next[k];
  if (!next.url) await sequelize.query(`DELETE FROM trial_generators WHERE id = :id AND partner_id = :partnerId`, { replacements: { id: g.id, partnerId } });
  else await writeCfg(partnerId, providerId, g, next);
  await audit({ actor, action: "panel_renewal.remove", entityType: "partner_provider", entityId: providerId });
  return { configured: false };
}
const writeCfg = (partnerId, providerId, g, cfg) => sequelize.query(g
  ? `UPDATE trial_generators SET config_enc = :enc, updated_at = now() WHERE provider_id = :providerId AND partner_id = :partnerId`
  // DNS sem gerador de teste: guarda só a renovação (gerador desligado, sem link de teste).
  : `INSERT INTO trial_generators (partner_id, provider_id, panel_type, config_enc, enabled) VALUES (:partnerId, :providerId, 'custom', :enc, false)`,
{ replacements: { enc: encryptSecret(JSON.stringify(cfg)), providerId, partnerId } });

/** Senha da linha, se alguma TV desta revenda neste DNS usa esse usuário. */
async function accountOf(partnerId, providerId, username) {
  const rows = await q(`SELECT credentials_enc AS enc, trim(mac) AS mac FROM activations WHERE partner_id = :partnerId AND provider_id = :providerId AND status <> 'revoked' AND credentials_enc IS NOT NULL`, { partnerId, providerId });
  for (const r of rows) {
    try { const c = JSON.parse(decryptSecret(r.enc)); if (String(c.username).toLowerCase() === username.toLowerCase()) return { username: c.username, password: c.password || "", mac: r.mac }; } catch { /* */ }
  }
  return null;
}

/** Mostra o que seria enviado, sem chamar a renovação (não gasta crédito). */
export async function previewRenewal(partnerId, providerId, { username, months }) {
  const { cfg: all } = await rowOf(partnerId, providerId);
  const cfg = renewConfigOf(all);
  if (!cfg) throw new AppError(404, "RENEW_NOT_CONFIGURED", "Salve a configuração da renovação primeiro.");
  const acc = await accountOf(partnerId, providerId, username);
  if (cfg.type === "neey") {
    const c = await neeyLookup(cfg, username);
    return { method: "POST", host: new URL(cfg.url).host, body: "", known: !!acc, currentUntil: c.until ? isoDay(c.until) : null, login: true, trial: c.trial, monthly: c.monthly, credits: c.credits };
  }
  const current = acc ? await lineExpiry(await providerUrl(partnerId, providerId), acc.username, acc.password) : null;
  const now = Math.floor(Date.now() / 1000);
  const call = await buildCall(cfg, { username, password: acc?.password || "", months, exp: addMonthsSec(Math.max(current || 0, now), months), mac: acc?.mac || "", phone: "", name: "" }, { lookup: false });
  const u = new URL(call.url);
  const hide = (t) => { let s = String(t ?? ""); for (const x of [acc?.password, cfg.apiKey, cfg.secret]) if (x) for (const y of [x, encodeURIComponent(x)]) s = s.split(y).join("••••"); return mask(s); };
  return { method: call.method, host: u.host, body: call.body ? hide(call.body) : "", known: !!acc, currentUntil: current ? isoDay(current) : null };
}

/** Renova DE VERDADE uma linha escolhida, para validar a configuração. Gasta crédito: a tela pede confirmação. */
export async function testRenewal(partnerId, providerId, { username, months }, actor) {
  const acc = await accountOf(partnerId, providerId, username);
  if (!acc) throw new AppError(404, "RENEW_ACCOUNT_NOT_FOUND", "Nenhuma TV sua neste DNS usa esse usuário. Escolha um usuário de um cliente seu.");
  const r = await renewLine(partnerId, providerId, { username: acc.username, password: acc.password, months, until: null, mac: acc.mac });
  await audit({ actor, action: "panel_renewal.test", entityType: "partner_provider", entityId: providerId, metadata: { username: acc.username, months, status: r.status, verified: !!r.verified } });
  return r;
}
