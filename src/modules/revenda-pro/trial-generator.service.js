/*
 * Gerador de teste do Revenda Pro.
 *
 * Fluxo: o revendedor lê o QR code da TV → "Gerar teste" → o servidor chama a API do painel IPTV (a mesma usada pelos bots
 * de WhatsApp) → recebe usuário/senha de teste → ativa a TV com o código do DNS (mesmo caminho da ativação manual, que já
 * confere a conta no servidor). Ninguém digita nada na TV.
 *
 * Tipos de painel (o revendedor escolhe ao cadastrar):
 *  - xui:     XUI.one, API oficial (?api_key=…&action=create_line). Nós criamos usuário/senha e o painel cria a linha de teste.
 *  - xtream:  Xtream UI antigo (api.php?action=user&sub=create). Exige o IP da VPS DeltaTV liberado na API do painel.
 *  - chatbot: "link de teste"/chatbot dos painéis de revenda (Sigma, kOffice, PlayFast, Warez, GOAT, Club…). O painel devolve
 *             JSON ou o texto pronto do bot ("Usuário: … Senha: …"); a leitura é automática.
 *  - deadpool: usa o acesso do painel Deadpool em que o DNS está (Painéis) ou, sem painel, o digitado no gerador; escolhe-se qual teste gerar.
 *  - custom:  qualquer outra API: método, cabeçalhos e corpo com variáveis {mac} {phone} {name} {hours} {username} {password} {exp}.
 *
 * Segurança: URL e token ficam cifrados no banco e nunca voltam ao navegador; chamadas só para endereços públicos
 * (proteção SSRF a cada conexão); limites por dia e por TV; a senha gerada nunca é gravada no histórico nem no log.
 */
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { Device } from "../../db/models/index.js";
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { decryptSecret, encryptSecret } from "../../shared/crypto.js";
import { normalizeMac } from "../../shared/mac.js";
import { assertPublicUrl, parseHttpUrl, safeLookup } from "../../shared/ssrf.js";
import * as reseller from "../devices/reseller-devices.service.js";
import * as clientSvc from "../clients/client.service.js";
import { renewConfigOf } from "./panel-renew.types.js";
import { trace } from "./panel-trace.js";

const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const MAX_BODY = 256 * 1024;
const TIMEOUT_MS = 20_000;

export const PANELS = {
  xui: { label: "XUI.one", fields: ["url", "apiKey", "packageId"],
    help: "Endereço da API com o código de acesso (ex.: http://painel.com:8080/AbCdEf/) e a API Key do seu usuário no XUI." },
  xtream: { label: "Xtream UI (antigo)", fields: ["url", "bouquets"],
    help: "Endereço do painel (ex.: http://painel.com:25500). Libere o IP da VPS DeltaTV na API do painel." },
  chatbot: { label: "Link de teste / Chatbot (Sigma, kOffice, PlayFast, Warez, GOAT, Club e outros)", fields: ["url", "method", "message"],
    help: "No seu painel procure por “Chatbot”, “API de teste” ou “Teste automático” e cole aqui o link completo (com o token)." },
  deadpool: { label: "Deadpool", fields: ["planId"], feature: "painel-deadpool",
    help: "O teste é criado no seu painel Deadpool. A duração é a do teste escolhido." },
  custom: { label: "Outro painel (personalizado)", fields: ["url", "method", "headers", "body"],
    help: "Use as variáveis {mac} {phone} {name} {hours} {username} {password} {exp} no link ou no corpo." },
};

/* ------------------------------------------------------------------ leitura de usuário e senha da resposta */

const USER_KEYS = ["username", "user_name", "usuario", "usuário", "user", "login", "line_username"];
const PASS_KEYS = ["password", "senha", "pass", "pwd", "line_password"];
const clean = (v) => String(v ?? "").trim().replace(/^[*_`~"'«»]+|[*_`~"'.,;!)»]+$/g, "");

function walkJson(node, out, depth = 0) {
  if (depth > 8 || node == null) return;
  if (Array.isArray(node)) { for (const x of node) walkJson(x, out, depth + 1); return; }
  if (typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      const key = k.toLowerCase();
      if ((typeof v === "string" || typeof v === "number") && String(v).trim()) {
        if (!out.username && USER_KEYS.includes(key)) out.username = clean(v);
        else if (!out.password && PASS_KEYS.includes(key)) out.password = clean(v);
        else if (typeof v === "string" && v.length > 8) out.texts.push(v);
      } else walkJson(v, out, depth + 1);
    }
    return;
  }
  if (typeof node === "string" && node.length > 8) out.texts.push(node);
}

function fromText(text) {
  const t = String(text)
    .replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/\\n/g, "\n").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
  // Links de lista: get.php?username=X&password=Y ou /live/X/Y/…
  let m = /[?&]username=([^&\s"'<>]+)&password=([^&\s"'<>]+)/i.exec(t);
  if (m) return { username: decodeURIComponent(m[1]), password: decodeURIComponent(m[2]) };
  const SEP = "\\s*[*_`]*\\s*(?:[:=：>➜→-]|é)\\s*[*_`]*\\s*";
  const VAL = "([^\\s|,;<>\"'`]{1,128})";
  const user = new RegExp("(?:^|[^a-z0-9])(?:usu[aá]rio|username|user|login)" + SEP + VAL, "i").exec(t);
  const pass = new RegExp("(?:^|[^a-z0-9])(?:senha|password|pass|pwd)" + SEP + VAL, "i").exec(t);
  if (user && pass) return { username: clean(user[1]), password: clean(pass[1]) };
  m = /\/(?:live|movie|series)\/([^/\s"'<>]+)\/([^/\s"'<>]+)\//i.exec(t);
  if (m) return { username: decodeURIComponent(m[1]), password: decodeURIComponent(m[2]) };
  return null;
}

/** Lê usuário e senha de qualquer formato: JSON (em qualquer nível), texto do bot, HTML ou link de lista. */
export function parseCredentials(raw) {
  const text = String(raw ?? "");
  let json = null;
  try { json = JSON.parse(text); } catch { /* não é JSON */ }
  if (json != null && typeof json === "object") {
    const out = { texts: [] };
    walkJson(json, out);
    if (out.username && out.password) return { username: out.username, password: out.password };
    for (const s of out.texts) { const r = fromText(s); if (r) return r; }
    return null;
  }
  return fromText(text);
}

/* ------------------------------------------------------------------ chamada HTTP segura */

export const request = (options, redirects = 2) => trace(options, send(options, redirects)); // trace: só anota durante o teste de integração
function send({ method, url, headers = {}, body = null, maxBody = MAX_BODY, timeoutMs = TIMEOUT_MS, signal }, redirects) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = parseHttpUrl(url); } catch (e) { return reject(e); }
    const client = u.protocol === "https:" ? https : http;
    const req = client.request(u, { method, headers: { "user-agent": "DeltaTV-Revenda/1.0", accept: "application/json, text/plain, */*", ...headers },
      lookup: safeLookup, timeout: timeoutMs, ...(signal ? { signal } : {}) }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        let next;
        try { next = new URL(res.headers.location, u); } catch { return reject(new AppError(502, "TRIAL_BAD_REDIRECT", "O painel respondeu com um redirecionamento inválido.")); }
        const keep = res.statusCode === 307 || res.statusCode === 308;
        const h = { ...headers };
        if (next.origin !== u.origin) delete h.authorization;
        return send({ method: keep ? method : "GET", url: next.href, headers: h, body: keep ? body : null, maxBody, timeoutMs, signal }, redirects - 1).then(resolve, reject);
      }
      let size = 0;
      const chunks = [];
      res.on("data", (c) => { size += c.length; if (size > maxBody) { reject(new AppError(502, "TRIAL_ANSWER_TOO_BIG", "O painel IPTV mandou uma resposta grande demais.")); res.destroy(); return; } chunks.push(c); });
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new AppError(504, "TRIAL_TIMEOUT", "O painel IPTV demorou demais para responder.")));
    req.on("error", (e) => reject(e instanceof AppError ? e : new AppError(502, "TRIAL_UNREACHABLE", "Não foi possível conectar ao painel IPTV.")));
    if (body != null) req.write(body);
    req.end();
  });
}

export const form = (obj) => new URLSearchParams(Object.entries(obj).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, String(x)]) : [[k, String(v)]]))).toString();
const brDate = (sec) => `${new Date((sec - 3 * 3600) * 1000).toISOString().slice(0, 19).replace("T", " ")} -03:00`;
const randUser = () => `dtv${crypto.randomInt(10_000_000, 99_999_999)}`;
const randPass = () => crypto.randomBytes(12).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 10).padEnd(10, "7");

/* Identificação do cliente para os links de chatbot: telefone só com dígitos (com DDI 55 quando vier sem) e MAC. */
export function chatbotIdentity({ phone, mac, name } = {}) {
  const out = {};
  let digits = String(phone || "").replace(/\D/g, "");
  if (digits.length === 10 || digits.length === 11) digits = `55${digits}`;
  if (digits.length >= 10) out.phone = digits;
  if (mac) out.mac = String(mac).toUpperCase();
  const clean = cleanName(name);
  if (clean && !/^Teste (DeltaTV|do gerador)$/i.test(clean)) { out.name = clean; out.nome = clean; }
  out.app = "DeltaTV";
  return out;
}
/** Nome do cliente para mandar ao painel: sem quebras de linha nem caracteres de controle, no máximo 60 letras. */
export function cleanName(name) {
  return String(name || "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
}
/* Acrescenta phone/mac/name/nome/app ao link sem sobrescrever o que o revendedor já colocou nele. */
export function withIdentity(url, who) {
  try {
    const u = new URL(url);
    for (const k of ["phone", "mac", "name", "nome", "app"]) if (who[k] && !u.searchParams.has(k)) u.searchParams.set(k, who[k]);
    return u.href;
  } catch { return url; }
}

export function fill(template, vars, encode) {
  return String(template ?? "").replace(/\{(mac|phone|name|hours|username|password|exp|months|days|package)\}/g, (_, k) => (encode ? encodeURIComponent(vars[k] ?? "") : String(vars[k] ?? "")));
}

/*
 * Fila por painel: muitos painéis (ex.: Sigma) limitam o link de teste a 1 pedido por intervalo POR IP, e todos os pedidos
 * saem da VPS. Quando o painel responde 429 com Retry-After, guardamos até quando ele pediu para esperar e o próximo pedido
 * para o MESMO painel aguarda esse tempo (se couber no tempo que a tela/bot pode esperar) em vez de ser barrado de novo.
 */
const nextAllowed = new Map(); // host -> timestamp
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hostOf = (u) => { try { return new URL(u).host; } catch { return ""; } };
function retryAfterMs(headers) {
  const h = headers || {};
  const ra = h["retry-after"];
  if (ra != null) {
    if (/^\d+(\.\d+)?$/.test(String(ra).trim())) return Math.ceil(Number(ra) * 1000);
    const at = Date.parse(ra);
    if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  }
  const reset = Number(h["x-ratelimit-reset"]);
  if (reset > 1e9) return Math.max(0, reset * 1000 - Date.now());
  if (reset > 0 && reset < 3600) return reset * 1000;
  return null;
}
const waitText = (ms) => (ms >= 90_000 ? `${Math.ceil(ms / 60_000)} min` : `${Math.ceil(ms / 1000)} s`);

/** Pede o teste ao painel e devolve { username, password, raw }. Erros explicam o que aconteceu em português simples. */
const chains = new Map(); // host -> fila (um pedido por vez para o mesmo painel)
export function callPanel(type, cfg, opts) {
  const host = hostOf(cfg.url) || "?";
  const prev = chains.get(host) || Promise.resolve();
  const run = prev.catch(() => {}).then(() => callPanelOnce(type, cfg, opts));
  const tail = run.catch(() => {});
  chains.set(host, tail);
  tail.then(() => { if (chains.get(host) === tail) chains.delete(host); });
  return run;
}

/** Quantas horas o teste dura: as que o painel informou ou, sem isso, as do gerador. */
export const trialEnd = (creds, hours) => {
  const endsAt = creds.until ? new Date(creds.until * 1000) : new Date(Date.now() + hours * 3600e3);
  return { endsAt, hours: creds.until ? Math.max(1, Math.round((endsAt - Date.now()) / 3600e3)) : hours };
};

/**
 * Acesso ao Deadpool: o digitado no gerador (`access: "own"`, para DNS sem painel) ou o do painel em que o DNS está, lido na hora:
 * trocar a senha em Painéis já vale para os testes.
 */
async function deadpoolOf(cfg, partnerId, providerId) {
  if (cfg.access === "own") {
    const { featureState } = await import("../features/features.service.js");
    if ((await featureState("painel-deadpool")) === "off") throw new AppError(409, "PANEL_PAUSED", "A ligação com o painel Deadpool está pausada pelo DeltaTV.");
    return { type: "deadpool", url: cfg.url, userId: cfg.userId, apiKey: cfg.apiKey };
  }
  const { panelOfDns } = await import("./iptv-panel.service.js"); // na hora: os dois módulos se usam
  const panel = await panelOfDns(partnerId, providerId);
  if (panel?.cfg.type !== "deadpool") throw new AppError(409, "TRIAL_PANEL_REQUIRED", "Este DNS não está num painel Deadpool. Digite o usuário e a senha do painel aqui, ou coloque o DNS no seu Deadpool em Painéis.");
  return panel.cfg;
}
/** Junta o acesso digitado com o salvo. A senha salva nunca vai para outro endereço nem com outro usuário sem ser digitada de novo. */
async function ownAccess(input, old) {
  const prev = old.access === "own" ? old : {};
  let url; try { const t = (input.url || "").trim() || prev.url || "https://deadpool.sbs"; url = parseHttpUrl(/^[a-z]+:\/\//i.test(t) ? t : `https://${t}`).origin; } catch { throw new AppError(422, "TRIAL_URL_REQUIRED", "Endereço do painel inválido."); }
  if (url.startsWith("http:") && process.env.ALLOW_PRIVATE_SOURCES !== "true") throw new AppError(422, "TRIAL_URL_REQUIRED", "Use o endereço com https://, para a sua senha ir protegida.");
  const userId = (input.userId || "").trim() || prev.userId || "";
  const apiKey = (input.apiKey || "").trim() || (prev.url === url && prev.userId === userId ? prev.apiKey : "");
  if (!userId || !apiKey) throw new AppError(422, "TRIAL_KEY_REQUIRED", "Digite o usuário e a senha do painel Deadpool.");
  await assertPublicUrl(url);
  return { access: "own", url, userId, apiKey };
}
const savedDeadpool = async (partnerId, providerId) => {
  const [g] = await q(`SELECT config_enc AS enc FROM trial_generators WHERE partner_id = :partnerId AND provider_id = :providerId AND panel_type = 'deadpool'`, { partnerId, providerId });
  try { return g ? JSON.parse(decryptSecret(g.enc)) : {}; } catch { return {}; }
};
async function allowDeadpool(partnerId) {
  const { featureOn } = await import("../features/features.service.js");
  if (!(await featureOn("painel-deadpool", partnerId))) throw new AppError(403, "FEATURE_NOT_AVAILABLE", "O painel Deadpool ainda não está liberado para a sua conta.");
}
/** Testes que o Deadpool oferece, com o acesso do painel do DNS ou o digitado (ainda sem salvar). Não cria nada. */
export async function trialPlans(partnerId, providerId, input = {}) {
  await providerOf(partnerId, providerId);
  if (input.access === "own") await allowDeadpool(partnerId);
  const access = input.access === "own" ? await ownAccess(input, await savedDeadpool(partnerId, providerId)) : {};
  const { deadpoolPlans } = await import("./panel-deadpool.js");
  return { plans: await deadpoolPlans(await deadpoolOf(access, partnerId, providerId)) };
}

async function callPanelOnce(type, cfg, { hours, maxConnections, mac = "", phone = "", name = "", maxWaitMs = 15_000 }, retried = false) {
  if (!cfg.url) throw new AppError(404, "TRIAL_NOT_CONFIGURED", "Este DNS só tem a renovação configurada. Configure o gerador de teste primeiro.");
  if (type === "deadpool") {
    const { deadpoolTrial } = await import("./panel-deadpool.js");
    return deadpoolTrial(await deadpoolOf(cfg, cfg.dns?.partnerId, cfg.dns?.providerId), cfg.planId);
  }
  const started = Date.now();
  const host = hostOf(cfg.url);
  // Painel pediu para esperar há pouco: espera aqui (dentro do limite) em vez de levar outro "limite atingido".
  const hold = (nextAllowed.get(host) || 0) - Date.now();
  if (hold > 0) {
    if (hold > maxWaitMs) throw new AppError(429, "TRIAL_PANEL_LIMIT", `O painel IPTV só libera outro teste daqui a ${waitText(hold)}. Tente de novo em seguida.`);
    await sleep(hold + 300);
  }
  const exp = Math.floor(Date.now() / 1000) + hours * 3600;
  const vars = { mac, phone, name: name || "Teste DeltaTV", hours: String(hours), username: randUser(), password: randPass(), exp: String(exp) };
  let res, ours = null;

  if (type === "xui") {
    const base = new URL(cfg.url.endsWith("/") ? cfg.url : `${cfg.url}/`);
    base.searchParams.set("api_key", cfg.apiKey || "");
    base.searchParams.set("action", "create_line");
    ours = { username: vars.username, password: vars.password };
    const data = { username: ours.username, password: ours.password, max_connections: maxConnections, exp_date: brDate(exp), is_trial: 1, notes: `Teste DeltaTV ${mac}`.trim(),
      trial: 1, reseller_notes: `Teste DeltaTV ${mac}`.trim() }; // conta de revenda: sem "trial", o XUI cria um cliente PAGO e desconta crédito
    if (cfg.packageId) data.package = cfg.packageId;
    const send = () => request({ method: "POST", url: base.href, headers: { "content-type": "application/x-www-form-urlencoded" }, body: form(data) });
    res = await send();
    let j = null; try { j = JSON.parse(res.text); } catch { /* */ }
    if (j?.status === "STATUS_INVALID_DATE") { data.exp_date = exp; res = await send(); try { j = JSON.parse(res.text); } catch { j = null; } } // versão que só aceita o número
    if (j && j.status && j.status !== "STATUS_SUCCESS") throw new AppError(502, "TRIAL_PANEL_REFUSED", `O XUI recusou: ${String(j.error || j.message || j.status).slice(0, 160)}`);
  } else if (type === "xtream") {
    const base = cfg.url.replace(/\/+$/, "");
    ours = { username: vars.username, password: vars.password };
    const data = { "user_data[username]": ours.username, "user_data[password]": ours.password, "user_data[max_connections]": maxConnections,
      "user_data[exp_date]": exp, "user_data[is_trial]": 1 };
    if (cfg.bouquets) data["user_data[bouquet]"] = JSON.stringify(String(cfg.bouquets).split(/[,\s]+/).filter(Boolean).map(Number));
    res = await request({ method: "POST", url: `${base}/api.php?action=user&sub=create`, headers: { "content-type": "application/x-www-form-urlencoded" }, body: form(data) });
    let j = null; try { j = JSON.parse(res.text); } catch { /* */ }
    if (j && j.result === false) throw new AppError(502, "TRIAL_PANEL_REFUSED", `O Xtream UI recusou: ${String(j.error || "sem detalhe").slice(0, 160)}. Confira se o IP da VPS está liberado na API.`);
  } else if (type === "chatbot") {
    // Quem pediu o teste vai junto, nos nomes que esses painéis leem (phone=5511999999999, mac=AA:BB:…), no link e no corpo.
    // Sem isso o painel não sabe quem é o cliente e conta todos os pedidos da VPS como um só aparelho ("limite desta rede").
    const who = chatbotIdentity({ phone, mac, name });
    const url = withIdentity(fill(cfg.url, vars, true), who);
    const message = cfg.message || "teste";
    // Formato dos apps de resposta automática do WhatsApp, que estes links de painel costumam esperar.
    // O "remetente" precisa ser único por cliente: painéis com "1 teste por número" recusariam um remetente fixo.
    const botBody = JSON.stringify({ ...who, appPackageName: "tkstudio.autoresponderforwa", messengerPackageName: "com.whatsapp",
      query: { sender: who.phone || (mac ? `DeltaTV ${mac}` : `DeltaTV ${crypto.randomBytes(3).toString("hex")}`), message, isGroup: false, groupParticipant: "", ruleId: 1, isTestMessage: false } });
    const method = cfg.method || "auto";
    if (method === "GET") res = await request({ method: "GET", url });
    else {
      res = await request({ method: "POST", url, headers: { "content-type": "application/json" }, body: botBody });
      // "Automático": se o painel não aceita POST, tenta GET (um 4xx/405 não cria teste).
      if (method === "auto" && [404, 405, 415].includes(res.status)) res = await request({ method: "GET", url });
    }
  } else if (type === "custom") {
    const url = fill(cfg.url, vars, true);
    let headers = {};
    if (cfg.headers) { try { headers = JSON.parse(fill(cfg.headers, vars, false)); } catch { throw new AppError(422, "TRIAL_BAD_HEADERS", "Os cabeçalhos precisam ser um JSON, ex.: {\"Authorization\": \"Bearer …\"}."); } }
    const method = (cfg.method || "GET").toUpperCase();
    let body = null;
    if (method !== "GET" && cfg.body) {
      body = fill(cfg.body, vars, false);
      if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-type"))
        headers["content-type"] = /^\s*[{[]/.test(body) ? "application/json" : "application/x-www-form-urlencoded";
    }
    if (/\{(username|password)\}/.test(`${cfg.url}${cfg.body || ""}`)) ours = { username: vars.username, password: vars.password };
    res = await request({ method, url, headers, body });
  } else throw new AppError(422, "TRIAL_BAD_TYPE", "Tipo de painel inválido.");

  // Limite do painel (429): respeita o Retry-After dele e tenta UMA vez de novo, se couber no tempo de espera.
  if (res.status === 429) {
    const ra = retryAfterMs(res.headers);
    const wait = ra ?? (/^(|too many (requests|attempts)\.?|rate limit(ed)?|429)$/i.test(panelSays(res.text)) ? 6000 : null);
    if (ra != null && host) nextAllowed.set(host, Date.now() + ra);
    const budget = maxWaitMs - (Date.now() - started);
    if (wait != null && !retried && wait <= budget) {
      await sleep(wait + 500);
      return callPanelOnce(type, cfg, { hours, maxConnections, mac, phone, name, maxWaitMs: Math.max(0, budget - wait) }, true);
    }
    if (wait != null && wait > budget) {
      const said0 = panelSays(res.text);
      throw new AppError(429, "TRIAL_PANEL_LIMIT", `O painel IPTV só libera outro teste daqui a ${waitText(wait)}.${said0 ? ` O painel disse: “${said0}”` : ""}`);
    }
  }
  const said = panelSays(res.text);
  const why = said ? ` O painel disse: “${said}”` : "";
  // "Limite desta rede": o painel acha que o cliente (número/aparelho) já pegou teste. Enviamos phone/mac para ele distinguir.
  if (res.status >= 400 && /\b(rede|ip|network|endere[cç]o)\b/i.test(said)) {
    throw new AppError(429, "TRIAL_PANEL_NETWORK_LIMIT", `O painel IPTV barrou por "limite desta rede": ele achou que este cliente (número do WhatsApp ou aparelho) já pegou teste. Se acontecer com clientes novos, peça ao dono do painel para contar o limite pelo número do cliente.${why}`);
  }
  if (res.status === 401 || res.status === 403) throw new AppError(502, "TRIAL_PANEL_AUTH", `O painel recusou o acesso: confira o token/API Key (e, no Xtream UI, o IP liberado).${why}`, { raw: mask(res.text) });
  if (res.status === 429) throw new AppError(429, "TRIAL_PANEL_LIMIT", `O painel IPTV limitou os testes agora (intervalo entre testes, limite do dia ou créditos).${why}`, { raw: mask(res.text) });
  if (res.status >= 400) throw new AppError(502, "TRIAL_PANEL_ERROR", `O painel IPTV respondeu com erro ${res.status}.${why}`, { raw: mask(res.text) });
  const parsed = parseCredentials(res.text) || ours;
  if (!parsed?.username || !parsed?.password) {
    throw new AppError(502, "TRIAL_NO_CREDENTIALS", "O painel respondeu, mas não encontrei usuário e senha na resposta.", { raw: mask(res.text) });
  }
  return { username: parsed.username, password: parsed.password, raw: res.text };
}

/** O motivo que o painel escreveu na resposta de erro (JSON message/error/replies ou texto curto), sem segredos. */
export function panelSays(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return "";
  let msg = "";
  try {
    const j = JSON.parse(raw);
    msg = j?.message || j?.error || j?.msg || j?.mensagem || j?.erro || j?.detail || j?.reason
      || (Array.isArray(j?.replies) ? j.replies.map((r) => r?.message).filter(Boolean).join(" ") : "") || "";
    if (typeof msg !== "string") msg = JSON.stringify(msg);
  } catch { msg = /<html|<!doctype/i.test(raw) ? "" : raw; }
  return mask(msg.replace(/\s+/g, " ").trim(), []).slice(0, 180);
}

/** Trecho da resposta para mostrar ao revendedor, sem senhas e tokens. */
export function mask(text, secrets = []) {
  let t = String(text ?? "").slice(0, 900);
  for (const s of secrets.filter((x) => x && String(x).length >= 3)) t = t.split(String(s)).join("••••");
  return t.replace(/((?:senha|password|pass|pwd|api_key|token)["']?\s*[:=]\s*["']?)[^\s"',&<]+/gi, "$1••••");
}

/* ------------------------------------------------------------------ configuração por DNS */

const VIEW = `g.id, g.provider_id AS "providerId", g.panel_type AS "panelType", g.hours, g.max_connections AS "maxConnections",
  g.daily_limit AS "dailyLimit", g.cooldown_days AS "cooldownDays", g.enabled, g.last_ok_at AS "lastOkAt", g.last_error AS "lastError",
  g.config_enc AS "configEnc", g.updated_at AS "updatedAt"`;

function publicView(row) {
  let cfg = {};
  try { cfg = JSON.parse(decryptSecret(row.configEnc)); } catch { /* chave trocada: tratar como vazio */ }
  const { configEnc, ...rest } = row;
  let host = "";
  try { host = new URL(cfg.url.replace(/\{[a-z]+\}/g, "x")).host; } catch { /* */ }
  return { ...rest, lastError: noIp(rest.lastError), host, hasKey: !!cfg.apiKey, packageId: cfg.packageId || "", planId: cfg.planId || "", access: cfg.access || "", userId: cfg.userId || "", bouquets: cfg.bouquets || "", method: cfg.method || "",
    message: cfg.message || "", hasHeaders: !!cfg.headers, body: cfg.body || "",
    trialConfigured: !!cfg.url };
}

async function providerOf(partnerId, providerId) {
  const [p] = await q(`SELECT id, name, base_url AS "baseUrl", status FROM partner_providers WHERE id = :providerId AND partner_id = :partnerId AND deleted_at IS NULL`, { providerId, partnerId });
  if (!p) throw new AppError(404, "NOT_FOUND", "DNS não encontrado.");
  return p;
}

export async function listGenerators(partnerId) {
  const { featureOn } = await import("../features/features.service.js");
  const shown = await Promise.all(Object.values(PANELS).map((p) => !p.feature || featureOn(p.feature, partnerId)));
  const [rows, today, recent] = await Promise.all([
    q(`SELECT ${VIEW} FROM trial_generators g WHERE g.partner_id = :partnerId`, { partnerId }),
    q(`SELECT generator_id AS "generatorId", count(*)::int AS n FROM trial_generations WHERE partner_id = :partnerId AND status = 'ok' AND NOT is_check
       AND created_at > now() - interval '24 hours' GROUP BY generator_id`, { partnerId }),
    q(`SELECT t.mac, t.phone, t.source, t.username, t.status, t.error, t.is_check AS "isCheck", t.created_at AS "createdAt", p.name AS "providerName"
       FROM trial_generations t LEFT JOIN partner_providers p ON p.id = t.provider_id
       WHERE t.partner_id = :partnerId ORDER BY t.created_at DESC LIMIT 30`, { partnerId }),
  ]);
  const used = new Map(today.map((r) => [r.generatorId, r.n]));
  return { panels: Object.fromEntries(Object.entries(PANELS).filter(([k], i) => shown[i] || rows.some((r) => r.panelType === k)).map(([k, v]) => [k, { label: v.label, fields: v.fields, help: v.help }])),
    generators: rows.map((r) => ({ ...publicView(r), usedToday: used.get(r.id) || 0 })), recent: recent.map((r) => ({ ...r, error: noIp(r.error) })) };
}

export async function saveGenerator(partnerId, providerId, input, actor) {
  await providerOf(partnerId, providerId);
  const type = input.panelType;
  if (!PANELS[type]) throw new AppError(422, "TRIAL_BAD_TYPE", "Escolha o tipo do painel.");
  const [existing] = await q(`SELECT ${VIEW} FROM trial_generators g WHERE g.provider_id = :providerId AND g.partner_id = :partnerId`, { providerId, partnerId });
  let old = {};
  if (existing) { try { old = JSON.parse(decryptSecret(existing.configEnc)); } catch { /* */ } }
  let dead = null;
  if (type === "deadpool") {
    const prev = existing?.panelType === "deadpool" ? old : {};
    if ((input.access || prev.access) === "own") {
      dead = await ownAccess(input, prev);
      if (["access", "url", "userId", "apiKey"].some((k) => dead[k] !== prev[k])) {
        await allowDeadpool(partnerId);
        await (await import("./panel-deadpool.js")).deadpoolPlans(dead); // acesso novo: confere o login antes de guardar
      }
    } else dead = { access: "panel", url: (await deadpoolOf({}, partnerId, providerId)).url };
  }
  if (dead && !/^\d{1,9}$/.test(input.planId || old.planId || "")) throw new AppError(422, "TRIAL_PLAN_REQUIRED", "Escolha qual teste do Deadpool gerar.");
  if (!dead && existing?.panelType === "deadpool") old = { renew: old.renew }; // o endereço salvo era o do Deadpool
  // Segredos em branco = manter os que já estavam salvos.
  const cfg = {
    url: dead ? dead.url : (input.url || "").trim() || old.url || "",
    apiKey: input.apiKey ? input.apiKey.trim() : (existing?.panelType === type ? old.apiKey : "") || "",
    packageId: (input.packageId ?? old.packageId ?? "").toString().trim(),
    bouquets: (input.bouquets ?? old.bouquets ?? "").toString().trim(),
    method: input.method ?? old.method ?? "",
    message: (input.message ?? old.message ?? "").trim(),
    headers: input.headers !== undefined ? (input.headers || "").trim() : old.headers || "",
    body: input.body !== undefined ? (input.body || "") : old.body || "",
    // Renovação da linha (opcional): link da API do painel que estende a linha. "" apaga; ausente mantém.
    renewUrl: input.renewUrl !== undefined ? (input.renewUrl || "").trim() : old.renewUrl || "",
    renewMethod: input.renewMethod !== undefined ? (input.renewMethod || "") : old.renewMethod || "",
    renewBody: input.renewBody !== undefined ? (input.renewBody || "") : old.renewBody || "",
    renewHeaders: input.renewHeaders !== undefined ? (input.renewHeaders || "").trim() : old.renewHeaders || "",
  };
  if (dead) Object.assign(cfg, { access: dead.access, userId: dead.userId || "", apiKey: dead.apiKey || "", planId: input.planId || old.planId });
  // A renovação no painel IPTV é salva à parte (panel-renew.service.js): editar o gerador não pode apagá-la.
  if (old.renew && !input.renewUrl) { cfg.renew = old.renew; for (const k of ["renewUrl", "renewMethod", "renewBody", "renewHeaders"]) delete cfg[k]; }
  if (cfg.renewUrl) await assertPublicUrl(cfg.renewUrl.replace(/\{[a-z]+\}/g, "x"));
  if (cfg.renewHeaders) { try { JSON.parse(cfg.renewHeaders.replace(/\{[a-z]+\}/g, "x")); } catch { throw new AppError(422, "TRIAL_BAD_HEADERS", "Os cabeçalhos da renovação precisam ser um JSON válido."); } }
  if (!cfg.url) throw new AppError(422, "TRIAL_URL_REQUIRED", "Informe o endereço (URL) da API do painel.");
  await assertPublicUrl(cfg.url.replace(/\{[a-z]+\}/g, "x"));
  if (type === "xui" && !cfg.apiKey) throw new AppError(422, "TRIAL_KEY_REQUIRED", "Informe a API Key do XUI.");
  if (type === "custom" && cfg.headers) { try { JSON.parse(cfg.headers.replace(/\{[a-z]+\}/g, "x")); } catch { throw new AppError(422, "TRIAL_BAD_HEADERS", "Os cabeçalhos precisam ser um JSON válido."); } }
  const values = { partnerId, providerId, type, enc: encryptSecret(JSON.stringify(cfg)), hours: input.hours, maxConnections: input.maxConnections,
    dailyLimit: input.dailyLimit, cooldownDays: input.cooldownDays, enabled: input.enabled !== false };
  await sequelize.query(`INSERT INTO trial_generators (partner_id, provider_id, panel_type, config_enc, hours, max_connections, daily_limit, cooldown_days, enabled)
    VALUES (:partnerId, :providerId, :type, :enc, :hours, :maxConnections, :dailyLimit, :cooldownDays, :enabled)
    ON CONFLICT (provider_id) DO UPDATE SET panel_type = EXCLUDED.panel_type, config_enc = EXCLUDED.config_enc, hours = EXCLUDED.hours,
      max_connections = EXCLUDED.max_connections, daily_limit = EXCLUDED.daily_limit, cooldown_days = EXCLUDED.cooldown_days,
      enabled = EXCLUDED.enabled, last_error = NULL, updated_at = now()`, { replacements: values });
  await audit({ actor, action: "trial_generator.save", entityType: "partner_provider", entityId: providerId,
    metadata: { panelType: type, host: (() => { try { return new URL(cfg.url.replace(/\{[a-z]+\}/g, "x")).host; } catch { return null; } })(), hours: input.hours, enabled: values.enabled } });
  return (await listGenerators(partnerId)).generators.find((g) => g.providerId === providerId);
}

export async function removeGenerator(partnerId, providerId, actor) {
  // Tem renovação configurada neste DNS? Apaga só o gerador de teste.
  const [cur] = await q(`SELECT ${VIEW} FROM trial_generators g WHERE g.provider_id = :providerId AND g.partner_id = :partnerId`, { providerId, partnerId });
  let renew = null;
  if (cur) { try { renew = renewConfigOf(JSON.parse(decryptSecret(cur.configEnc))); } catch { /* */ } }
  if (renew) {
    await sequelize.query(`UPDATE trial_generators SET panel_type = 'custom', enabled = false, last_error = NULL, config_enc = :enc, updated_at = now() WHERE id = :id`,
      { replacements: { id: cur.id, enc: encryptSecret(JSON.stringify({ url: "", renew })) } });
    await audit({ actor, action: "trial_generator.remove", entityType: "partner_provider", entityId: providerId, metadata: { keptRenewal: true } });
    return { ok: true };
  }
  const rows = await q(`DELETE FROM trial_generators WHERE provider_id = :providerId AND partner_id = :partnerId RETURNING id`, { providerId, partnerId });
  if (!rows.length) throw new AppError(404, "NOT_FOUND", "Gerador não encontrado.");
  await audit({ actor, action: "trial_generator.remove", entityType: "partner_provider", entityId: providerId });
  return { ok: true };
}

export async function loadGenerator(partnerId, providerId) {
  const [g] = await q(`SELECT ${VIEW} FROM trial_generators g WHERE g.partner_id = :partnerId
    ${providerId ? "AND g.provider_id = :providerId" : "AND g.enabled"} ORDER BY g.updated_at DESC LIMIT 1`, { partnerId, providerId: providerId || null });
  if (!g) throw new AppError(404, "TRIAL_NOT_CONFIGURED", "Configure o gerador de teste em “DNS e códigos” primeiro.");
  let cfg;
  try { cfg = JSON.parse(decryptSecret(g.configEnc)); } catch { throw new AppError(409, "TRIAL_CONFIG_UNREADABLE", "Não consegui ler a configuração do gerador. Salve de novo a URL e o token."); }
  return { g, cfg: { ...cfg, dns: { partnerId, providerId: g.providerId } } };
}

export const logRun = (row) => sequelize.query(`INSERT INTO trial_generations (partner_id, generator_id, provider_id, mac, username, status, error, activation_id, is_check, created_by, phone, source, client_name)
  VALUES (:partnerId, :generatorId, :providerId, :mac, :username, :status, :error, :activationId, :isCheck, :createdBy, :phone, :source, :clientName)`,
{ replacements: { username: null, error: null, activationId: null, mac: null, isCheck: false, createdBy: null, phone: null, source: "qr", ...row,
  clientName: cleanName(row.clientName) || null } }).catch(() => {});
export const note = (id, ok, error = null) => sequelize.query(`UPDATE trial_generators SET ${ok ? "last_ok_at = now(), last_error = NULL" : "last_error = :error"} WHERE id = :id`,
  { replacements: { id, error: error ? String(error).slice(0, 300) : null } }).catch(() => {});

/**
 * Cliente fictício e DIFERENTE a cada teste do gerador: painéis com "1 teste por número/aparelho" recusam identidade repetida
 * (o erro de "limite" que acontecia quando o teste ia sempre igual). Mesmo formato de um pedido real:
 * celular brasileiro com DDI (55 + DDD + 9 + 8 dígitos), MAC "local" (02:…, nunca de um fabricante) e nome.
 */
const DDDS = [11, 21, 31, 41, 51, 61, 71, 81, 85, 91];
export function randomCheckIdentity() {
  const ddd = DDDS[crypto.randomInt(DDDS.length)];
  const phone = `55${ddd}9${String(crypto.randomInt(10_000_000, 100_000_000))}`;
  const mac = ["02", ...Array.from(crypto.randomBytes(5), (b) => b.toString(16).padStart(2, "0"))].join(":").toUpperCase();
  return { phone, mac, name: "TESTE DE CONEXAO DELTATV" };
}

/** Botão "Testar gerador": cria um teste de verdade no painel (sem ativar TV) e mostra o que foi lido. */
export async function checkGenerator(partnerId, providerId, actor) {
  const { g, cfg } = await loadGenerator(partnerId, providerId);
  const who = randomCheckIdentity();
  try {
    const r = await callPanel(g.panelType, cfg, { hours: g.hours, maxConnections: g.maxConnections, ...who });
    await note(g.id, true);
    await logRun({ partnerId, generatorId: g.id, providerId: g.providerId, username: r.username, status: "ok", isCheck: true, createdBy: actor?.id || null });
    return { ok: true, username: r.username, passwordLength: r.password.length, raw: mask(r.raw, [r.password, cfg.apiKey]) };
  } catch (e) {
    await note(g.id, false, e.message);
    await logRun({ partnerId, generatorId: g.id, providerId: g.providerId, status: "error", error: e.message?.slice(0, 300), isCheck: true, createdBy: actor?.id || null });
    if (e instanceof AppError) { e.details = { ...(e.details || {}), raw: e.details?.raw ? mask(e.details.raw, [cfg.apiKey]) : undefined }; throw e; }
    throw new AppError(502, "TRIAL_FAILED", "Não foi possível gerar o teste no painel.");
  }
}

/** Gera o teste e já ativa a TV. */
export async function generateTrialForMac(partnerId, { mac: macInput, providerId = null, client = null }, actor) {
  const mac = normalizeMac(macInput);
  if (!mac) throw new AppError(400, "INVALID_MAC", "MAC inválido.");
  const { g, cfg } = await loadGenerator(partnerId, providerId);
  if (!g.enabled) throw new AppError(409, "TRIAL_DISABLED", "O gerador de teste deste DNS está desligado.");
  const provider = await providerOf(partnerId, g.providerId);
  if (provider.status !== "active") throw new AppError(409, "DNS_INACTIVE", `O DNS “${provider.name}” está desativado.`);
  const [code] = await q(`SELECT code FROM partner_codes WHERE partner_id = :partnerId AND provider_id = :providerId AND deleted_at IS NULL
    AND status = 'active' AND (expires_at IS NULL OR expires_at > now()) ORDER BY created_at DESC LIMIT 1`, { partnerId, providerId: g.providerId });
  if (!code) throw new AppError(409, "CODE_REQUIRED", `Crie o código do DNS “${provider.name}” em “DNS e códigos”.`);

  // Antes de gastar um teste no painel: a TV existe, não tem acesso ativo desta conta e não ganhou teste recentemente.
  const device = await Device.findOne({ where: { mac }, attributes: ["id"] });
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "MAC não encontrado. Abra o aplicativo DeltaTV na TV e leia o QR code de novo.");
  const [live] = await q(`SELECT id FROM activations WHERE device_id = :deviceId AND partner_id = :partnerId AND status = 'active' LIMIT 1`, { deviceId: device.id, partnerId });
  if (live) throw new AppError(409, "TV_ALREADY_ACTIVE", "Esta TV já tem acesso ativo com você. Use “Trocar o acesso” se quiser mudar.");
  const [prev] = await q(`SELECT created_at AS "createdAt" FROM trial_generations WHERE partner_id = :partnerId AND mac = :mac AND status = 'ok' AND NOT is_check
    AND created_at > now() - (:days * interval '1 day') ORDER BY created_at DESC LIMIT 1`, { partnerId, mac, days: g.cooldownDays });
  if (prev) throw new AppError(409, "TRIAL_ALREADY_USED", `Esta TV já ganhou teste em ${new Date(prev.createdAt).toLocaleDateString("pt-BR", { timeZone: "America/Fortaleza" })}. Novo teste só depois de ${g.cooldownDays} dias.`, { mac });
  const [{ n }] = await q(`SELECT count(*)::int AS n FROM trial_generations WHERE partner_id = :partnerId AND status = 'ok' AND NOT is_check AND created_at > now() - interval '24 hours'`, { partnerId });
  if (n >= g.dailyLimit) throw new AppError(429, "TRIAL_DAILY_LIMIT", `Limite de ${g.dailyLimit} testes em 24 horas atingido. Ajuste o limite no gerador se precisar.`);

  let creds;
  try {
    creds = await callPanel(g.panelType, cfg, { hours: g.hours, maxConnections: g.maxConnections, mac, phone: client?.phone || "", name: client?.name || "" });
    await note(g.id, true);
  } catch (e) {
    await note(g.id, false, e.message);
    await logRun({ partnerId, generatorId: g.id, providerId: g.providerId, mac, status: "error", error: e.message?.slice(0, 300), createdBy: actor?.id || null,
      clientName: client?.name, phone: client?.phone || null });
    if (e instanceof AppError) { if (e.details?.raw) e.details.raw = mask(e.details.raw, [cfg.apiKey]); throw e; }
    throw new AppError(502, "TRIAL_FAILED", "Não foi possível gerar o teste no painel.");
  }

  // Alguns painéis levam um instante para liberar a linha nova.
  await new Promise((r) => setTimeout(r, 1500));
  const partner = await reseller.loadReseller(partnerId);
  reseller.assertReseller(partner);
  let out;
  try {
    out = await reseller.configureByMac({ partner, actor, mac, input: { mode: "partner", confirm: true, code: code.code, username: creds.username, password: creds.password } });
  } catch (e) {
    await logRun({ partnerId, generatorId: g.id, providerId: g.providerId, mac, username: creds.username, status: "error",
      error: `Teste criado (${creds.username}), mas a TV não ativou: ${e.message}`.slice(0, 300), createdBy: actor?.id || null });
    throw new AppError(e.status || 502, e.code || "TRIAL_ACTIVATION_FAILED",
      `O teste foi criado no painel (usuário ${creds.username}), mas a TV não aceitou: ${e.message}`);
  }
  await logRun({ partnerId, generatorId: g.id, providerId: g.providerId, mac, username: creds.username, status: "ok", activationId: out?.activationId || null, createdBy: actor?.id || null,
    clientName: client?.name, phone: client?.phone || null });
  await audit({ actor, action: "trial.generate", entityType: "device", entityId: device.id,
    metadata: { mac, providerId: g.providerId, provider: provider.name, username: creds.username, hours: g.hours, panelType: g.panelType } });

  // Todo teste vira ficha de cliente com a etiqueta "Teste" e a hora em que acaba (sem nome: "Teste AA:BB:…").
  const { endsAt, hours } = trialEnd(creds, g.hours);
  let clientError = null;
  try {
    const due = endsAt.toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
    const name = client?.name?.trim() || `Teste ${mac}`;
    await clientSvc.upsertClientByMac({ partnerId, actor, input: { name, phone: client?.phone || null, dueDate: due, mac } });
    await clientSvc.markTrial({ partnerId, mac, endsAt });
  } catch (e) { clientError = e.message; }
  return { ok: true, mac, provider: provider.name, username: creds.username, hours,
    endsAt: endsAt.toISOString(), clientError };
}

/* ------------------------------------------------------------------ histórico de testes (listar e apagar) */

const SOURCES = { qr: "QR / painel", whatsapp: "WhatsApp" };
/** Erros antigos podiam citar o IP do servidor DeltaTV: nunca mostrar IP para a revenda. */
export const noIp = (t) => (t ? String(t).replace(/\s*\(?\bIP\s*\d{1,3}(\.\d{1,3}){3}\)?/gi, "").replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, "(oculto)") : t);
/**
 * Histórico de testes da PRÓPRIA revenda (nunca de outra conta da rede). Busca por MAC, WhatsApp, nome ou usuário.
 * Senha nunca sai daqui (nem é guardada nesta tabela).
 */
export async function listTrials(partnerId, { q: search = "", page = 1, pageSize = 20, checks = false } = {}) {
  const text = String(search || "").trim().slice(0, 60);
  const digits = text.replace(/\D/g, "");
  const where = [`t.partner_id = :partnerId`];
  if (!checks) where.push(`NOT t.is_check`);
  if (text) where.push(`(upper(coalesce(t.mac, '')) LIKE :like OR t.client_name ILIKE :ilike OR t.username ILIKE :ilike
    ${digits.length >= 4 ? `OR regexp_replace(coalesce(t.phone, ''), '[^0-9]', '', 'g') LIKE :digits` : ""})`);
  const repl = { partnerId, like: `%${text.toUpperCase()}%`, ilike: `%${text}%`, digits: `%${digits}%`, limit: pageSize, offset: (page - 1) * pageSize };
  const [rows, [{ total }]] = await Promise.all([
    q(`SELECT t.id, t.mac, t.phone, t.client_name AS "clientName", t.source, t.username, t.status, t.error, t.is_check AS "isCheck",
        t.created_at AS "createdAt", p.name AS "providerName"
      FROM trial_generations t LEFT JOIN partner_providers p ON p.id = t.provider_id
      WHERE ${where.join(" AND ")} ORDER BY t.created_at DESC LIMIT :limit OFFSET :offset`, repl),
    q(`SELECT count(*)::int AS total FROM trial_generations t WHERE ${where.join(" AND ")}`, repl),
  ]);
  return { data: rows.map((r) => ({ ...r, error: noIp(r.error), sourceLabel: r.isCheck ? "Teste de conexão" : SOURCES[r.source] || r.source })),
    meta: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) } };
}

/** Apaga testes do histórico (um, vários ou todos de uma TV). A TV/o WhatsApp volta a poder ganhar teste. */
export async function deleteTrials(partnerId, { ids = [], mac: macInput = null } = {}, actor) {
  const mac = macInput ? normalizeMac(macInput) : null;
  if (macInput && !mac) throw new AppError(400, "INVALID_MAC", "MAC inválido.");
  if (!ids.length && !mac) throw new AppError(400, "DELETE_TARGET_REQUIRED", "Escolha o que apagar.");
  const rows = await q(`DELETE FROM trial_generations WHERE partner_id = :partnerId
      AND (${ids.length ? "id IN (:ids)" : "false"} OR (:mac::text IS NOT NULL AND upper(mac) = :mac))
    RETURNING id, upper(mac) AS mac`, { partnerId, ids: ids.length ? ids : [null], mac });
  await audit({ actor, action: "revenda.trial.delete", entityType: "partner", entityId: partnerId,
    metadata: { deleted: rows.length, macs: [...new Set(rows.map((r) => r.mac).filter(Boolean))].slice(0, 20) } });
  return { deleted: rows.length };
}
