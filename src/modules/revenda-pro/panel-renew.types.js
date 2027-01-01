/*
 * Tipos de renovação no painel IPTV (só regras puras: sem banco e sem rede).
 *
 * Cada painel renova de um jeito. A revenda escolhe o tipo por DNS e preenche só os campos dele. Nenhum tipo é tratado como
 * "deu certo" só porque o painel respondeu: a renovação é conferida no vencimento da própria linha (ver panel-renew.service.js).
 */
import { byDeadpool, byLogin, bySigma, byPanelApi, bySigmaLogin } from "./panel-renew.util.js";
import { panelSays, parseCredentials } from "./trial-generator.service.js";

export const PERIODS = [1, 3, 6, 12];
export const RENEW_TYPES = {
  neey: { label: "Neey Imports", fields: ["userId", "apiKey", "url", "newPackage"], defaultUrl: "https://painel.neeyimports.sbs",
    help: "Painel Streaming Pro do Neey: o endereço já vem pronto. Use o mesmo usuário e senha com que você entra nele.",
    labels: { userId: "Usuário do painel", apiKey: "Senha do painel", url: "Endereço do painel (só se mudar)" } },
  login: { label: "Streaming Pro", fields: ["url", "userId", "apiKey", "newPackage"],
    help: "Para qualquer painel Streaming Pro, mesmo com outro nome ou logotipo (o Neey Imports é um deles). Digite o endereço, o usuário e a senha com que você entra nele. O DeltaTV confere na hora se dá para ligar.",
    labels: { url: "Endereço do painel", userId: "Usuário do painel", apiKey: "Senha do painel" } },
  deadpool: { label: "Deadpool", fields: ["userId", "apiKey", "url"], defaultUrl: "https://deadpool.sbs", feature: "painel-deadpool",
    help: "Painel Deadpool: o endereço já vem pronto. Use o mesmo usuário e senha com que você entra nele.",
    labels: { userId: "Usuário do painel", apiKey: "Senha do painel", url: "Endereço do painel (só se mudar)" } },
  xui: { label: "XUI.one", fields: ["url", "apiKey", "packages"],
    help: "Endereço da API com o código de acesso (ex.: http://painel.com:8080/AbCdEf/) e a API Key do seu usuário. Os pacotes podem ficar vazios: o DeltaTV descobre pelo período. Só informe o ID se houver mais de um pacote do mesmo período.",
    labels: { url: "Endereço da API do XUI", apiKey: "API Key" } },
  xtream: { label: "Xtream UI / Xtream Codes (antigo)", fields: ["url", "bouquets"],
    help: "Endereço do painel (ex.: http://painel.com:25500). O IP da VPS DeltaTV precisa estar liberado na API do painel.",
    labels: { url: "Endereço do painel", bouquets: "IDs dos bouquets para clientes novos (opcional)" } },
  sigma: { label: "Sigma", fields: ["url", "apiKey", "packages"],
    help: "No Sigma, abra Integrações → API de Revenda, crie um token e cole aqui. O endereço é o mesmo que você usa para entrar no painel.",
    // Permissões do token, com o que cada uma libera no DeltaTV.
    scopes: [["me.read", "seus créditos e vencimento"], ["me.dns.read", "seus DNS"], ["packages.read", "pacotes"], ["servers.read", "servidores"], ["customers.read", "ver clientes"], ["customers.renew", "renovar"], ["customers.create", "criar"], ["customers.update", "editar"],
      ["customers.change-package", "trocar o pacote"], ["customers.change-connections", "trocar as telas"], ["customers.delete", "apagar"], ["customers.courtesy-days", "dias de cortesia"], ["customers.resync", "sincronizar"]],
    labels: { url: "Endereço do painel Sigma", apiKey: "Token da API de Revenda" } },
  sigma_login: { label: "Sigma (usuário e senha)", fields: ["url", "userId", "apiKey", "packages"], feature: "sigma-login",
    help: "Digite o endereço, o usuário e a senha com que você entra no seu Sigma. O DeltaTV entra pela tela do painel para conferir, e isso pode levar até 1 minuto. Se o seu Sigma pedir captcha para entrar, a ligação é pelo token.",
    labels: { url: "Endereço do painel Sigma", userId: "Usuário do Sigma", apiKey: "Senha do Sigma" } },
  painel_api: { label: "Painel por API", fields: ["url", "panelName", "panelUrl", "userId", "secret", "apiKey", "packages"], feature: "painel-api",
    help: "Para qualquer painel, Sigma ou outro, ligado por uma API. O DeltaTV manda a ela o nome, o endereço, o usuário e a senha do painel em cada pedido: use só uma API de confiança. Se ela der um token, cole também. Se for uma rota para cada função, termine o endereço com {rota}.",
    labels: { url: "Endereço da API", panelName: "Qual é o painel", panelUrl: "Endereço do painel", userId: "Usuário do painel", secret: "Senha do painel", apiKey: "Token da API (se ela pedir)" } },
  chatbot: { label: "Link de renovação do Chatbot", fields: ["url", "method", "message"],
    help: "Para painéis que têm um link de chatbot SÓ para renovar (kOffice, PlayFast, Warez, GOAT, Club e outros, quando o painel oferece). Não use o link de teste.",
    labels: { url: "Link de renovação (com o token)" } },
  client_api: { label: "API de clientes (renew_client)", fields: ["url", "apiKey", "secret"],
    help: "Painéis cuja documentação mostra {URL}/renew_client/{TOKEN} com “secret”, “username” e “month”.",
    labels: { url: "URL base da API", apiKey: "Token", secret: "Chave secreta (secret)" } },
  activation: { label: "Activation Panel", fields: ["url", "apiKey", "newPackage"],
    help: "Use o endereço da API do painel (termina em api.php) e a API Key de revenda.",
    labels: { url: "Endereço da API", apiKey: "API Key de revenda" } },
  custom: { label: "Outro painel (personalizado)", fields: ["url", "method", "headers", "body", "packages"],
    help: "Copie da documentação do seu painel. Variáveis: {username} {password} {months} {days} {exp} {package} {mac} {phone}.",
    labels: { url: "Link de renovação" } },
};
const SECRET_FIELDS = ["url", "apiKey", "secret", "headers"]; // em branco = mantém; nunca voltam ao navegador

/** Configuração salva (inclui o formato antigo renewUrl/renewMethod/…, que vira "personalizado"). */
export function renewConfigOf(cfg = {}) {
  if (cfg.renew?.type) return cfg.renew;
  if (cfg.renewUrl) return { type: "custom", url: cfg.renewUrl, method: cfg.renewMethod || "", body: cfg.renewBody || "", headers: cfg.renewHeaders || "" };
  return null;
}
const hostOf = (u) => { try { return new URL(String(u).replace(/\{[a-z]+\}/g, "x")).host; } catch { return ""; } };
export function renewView(cfg) {
  const r = renewConfigOf(cfg);
  if (!r) return { configured: false };
  return { configured: true, type: r.type, label: RENEW_TYPES[r.type]?.label || r.type, host: hostOf(r.url), userId: r.userId || "", ...(r.type === "sigma" ? { legacy: !bySigma(r) } : {}), packages: r.packages || {},
    method: r.method || "", message: r.message || "", panelName: r.panelName || "", panelUrl: r.panelUrl || "", body: r.body || "", bouquets: r.bouquets || "", newPackage: r.newPackage || "", insecure: r.type === "login" && /^http:/i.test(r.url), saved: Object.fromEntries(SECRET_FIELDS.map((k) => [k, !!r[k]])) };
}
export const renewTypesView = () => Object.fromEntries(Object.entries(RENEW_TYPES).map(([k, v]) => [k, v]));

/** Mesmo link (host e caminho)? O link de TESTE do chatbot nunca pode ser usado para renovar: criaria uma linha nova. */
export function sameLink(a, b) {
  try {
    const x = new URL(a); const y = new URL(b);
    return x.host === y.host && x.pathname.replace(/\/+$/, "") === y.pathname.replace(/\/+$/, "") && x.search === y.search;
  } catch { return false; }
}

/** Junta o que veio da tela com o que já estava salvo e valida. Devolve { cfg } ou { error }. */
const originOf = (url) => { try { return new URL(url).origin; } catch { return ""; } };
/** Endereço do painel como a API precisa: com o caminho (XUI e painel em subpasta), sem a tela de entrada, sem “?” e sem “#”. Vazio = inválido. */
function panelAddress(text) {
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
    return !/^https?:$/.test(u.protocol) || u.username || u.password ? "" : `${u.origin}${u.pathname.replace(/\/+$/, "").replace(/\/(login(\.php)?|dashboard|index\.php)$/i, "").replace(/\/+$/, "")}`;
  } catch { return ""; }
}
/** Painel por API: confere e arruma o que foi digitado. Devolve o erro, ou "". */
function checkPanelApi(cfg, prev, input) {
  const MARK = "rota-da-acao"; const holes = cfg.url.match(/[{}]/g) ? cfg.url.split("{rota}").length - 1 : 0;
  if (/[{}]/.test(cfg.url.replace("{rota}", "")) || holes > 1) return "No endereço da API, use só {rota}, uma vez, ou nenhuma chave.";
  let u; try { u = new URL(cfg.url.replace("{rota}", MARK)); } catch { return "Endereço da API inválido."; }
  if (u.username || u.password || u.hash || (holes && !u.pathname.includes(MARK))) return "Endereço da API inválido.";
  if (u.protocol !== "https:" && process.env.ALLOW_PRIVATE_SOURCES !== "true") return "Use o endereço da API com https://, para a senha do painel ir protegida.";
  cfg.url = u.href.replace(MARK, "{rota}");
  // "Streaming Pro" e "streaming pro" são o mesmo painel para a API: streaming-pro
  cfg.panelName = cfg.panelName.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (!cfg.panelName) return "Informe qual é o painel. Ex.: Sigma.";
  if (!cfg.panelUrl || !cfg.userId || !cfg.secret) return "Preencha o endereço, o usuário e a senha do painel.";
  cfg.panelUrl = panelAddress(cfg.panelUrl); if (!cfg.panelUrl) return "Endereço do painel inválido.";
  // A senha e o token salvos nunca vão para outra API, nem a senha para outro painel ou usuário, sem serem digitados de novo.
  if (prev.secret && !input.secret && (prev.url !== cfg.url || prev.panelUrl !== cfg.panelUrl || prev.userId !== cfg.userId)) return "Você mudou o usuário ou o endereço: digite a senha do painel de novo.";
  if (prev.apiKey && !input.apiKey && prev.url !== cfg.url) cfg.apiKey = "";
  if (!/^[\x21-\x7e ]*$/.test(cfg.apiKey)) return "O token da API tem letras que não valem. Copie e cole de novo.";
  if (prev.actions && ["url", "panelName", "panelUrl", "userId"].every((k) => prev[k] === cfg[k])) cfg.actions = prev.actions;
  return "";
}
export function mergeRenewConfig(input, old, trialCfg = {}, trialType = "") {
  const def = RENEW_TYPES[input.type];
  if (!def) return { error: "Escolha o tipo do painel para renovar." };
  const prev = old?.type === input.type ? old : {};
  const cfg = { type: input.type };
  for (const f of def.fields) {
    if (f === "packages") {
      cfg.packages = {};
      const src = input.packages ?? prev.packages ?? {};
      for (const m of PERIODS) { const v = String(src[m] ?? "").trim(); if (v) cfg.packages[m] = v.slice(0, 60); }
    } else if (f === "newPackage") { const v = String(input[f] ?? prev[f] ?? "").trim().slice(0, 120); if (v) cfg[f] = v; }
    else if (SECRET_FIELDS.includes(f)) cfg[f] = String(input[f] || "").trim() || prev[f] || "";
    else cfg[f] = String(input[f] ?? prev[f] ?? "").trim();
  }
  // Token de integração antigo do Sigma: continua valendo até a revenda colar o token da API de Revenda.
  if (input.type === "sigma") { const user = String(input.userId || "").trim() || (input.apiKey ? "" : prev.userId || ""); if (user) cfg.userId = user; }
  const oldSigma = input.type === "sigma" && !!cfg.userId;
  // Mesmo painel do gerador de teste: aproveita endereço e chave.
  if (trialType === input.type && ["xui", "xtream"].includes(input.type)) { cfg.url ||= trialCfg.url || ""; if (input.type === "xui") cfg.apiKey ||= trialCfg.apiKey || ""; }
  if (def.defaultUrl) cfg.url ||= def.defaultUrl;
  if ((input.type === "login" || bySigma(cfg)) && cfg.url && !/^[a-z]+:\/\//i.test(cfg.url)) cfg.url = `https://${cfg.url}`; // digitou só "painel.exemplo.com"
  if (!cfg.url) return { error: "Informe o endereço (URL) para renovar." };
  if (!/^https?:\/\//i.test(cfg.url)) return { error: "O endereço precisa começar com http:// ou https://." };
  if (byPanelApi(cfg)) {
    const error = checkPanelApi(cfg, prev, input); if (error) return { error };
  } else for (const f of ["apiKey", "secret"]) if (def.fields.includes(f) && !cfg[f]) return { error: `Preencha “${def.labels[f]}”.` };
  if (["neey", "login", "sigma_login", "deadpool"].includes(input.type) && !cfg.userId) return { error: `Preencha “${def.labels.userId}”.` };
  if (byLogin(input) || byDeadpool(input)) {
    try { cfg.url = new URL(cfg.url).origin; } catch { return { error: "Endereço do painel inválido." }; }
    // A senha salva nunca é enviada a outro endereço nem usada com outro usuário sem ser digitada de novo.
    if (prev.apiKey && !input.apiKey && (originOf(prev.url) !== cfg.url || prev.userId !== cfg.userId)) return { error: "Você mudou o usuário ou o endereço: digite a senha do painel de novo." };
    if (input.type !== "login" && cfg.url.startsWith("http:") && process.env.ALLOW_PRIVATE_SOURCES !== "true") return { error: "Use o endereço com https://, para a sua senha ir protegida." };
  }
  if (/\/api\/chatbot\/[^/]+\/[^/]+\/?$/i.test(cfg.url.split("?")[0]) && ["sigma", "sigma_login"].includes(input.type)) return { error: `Este é o link de teste do chatbot. Informe só o endereço do painel Sigma${input.type === "sigma" ? " e o token da API de Revenda" : ""}.` };
  if (bySigma(cfg) && !byPanelApi(cfg)) {
    try { cfg.url = new URL(cfg.url).origin; } catch { return { error: "Endereço do painel inválido." }; }
    if (bySigmaLogin(cfg) && prev.apiKey && !input.apiKey && (originOf(prev.url) !== cfg.url || prev.userId !== cfg.userId)) return { error: "Você mudou o usuário ou o endereço: digite a senha do painel de novo." };
    if (prev.apiKey && !input.apiKey && originOf(prev.url) !== cfg.url) return { error: "Você mudou o endereço: cole o token de novo." }; // o token nunca vai para outro endereço
    if (cfg.url.startsWith("http:") && process.env.ALLOW_PRIVATE_SOURCES !== "true") return { error: `Use o endereço com https://, para ${bySigmaLogin(cfg) ? "a sua senha ir protegida" : "o seu token ir protegido"}.` };
  }
  if ((def.packagesRequired || oldSigma) && !Object.keys(cfg.packages).length) return { error: "Informe o ID do pacote de pelo menos um período." };
  if (input.type === "chatbot" && trialCfg.url && sameLink(cfg.url, trialCfg.url)) return { error: "Este é o link de TESTE: ele criaria um teste novo em vez de renovar. Use o link de renovação do seu painel." };
  if (cfg.headers) { try { JSON.parse(cfg.headers.replace(/\{[a-z]+\}/g, "1")); } catch { return { error: "Os cabeçalhos precisam ser um JSON válido." }; } }
  if (input.type === "custom" && !/\{username\}/.test(`${cfg.url}${cfg.body}${cfg.headers}`)) return { error: "Coloque {username} no link ou no corpo: sem ele o painel não sabe quem renovar." };
  return { cfg };
}

const NO = /\b(n[aã]o (foi|p[oô]de|encontrad|existe|autorizad|renovad)|inv[aá]lid|inexistente|insuficiente|sem cr[eé]dito|falh(a|ou)|erro|error|fail(ed|ure)?|denied|not found|unauthori[sz]ed|forbidden|invalid|insufficient|recusad|negad|bloquead)/i;
const YES = /\b(renovad[oa]|renova[cç][aã]o (feita|realizada|conclu[ií]da|efetuada)|renewed|renew(al)? success|success(ful(ly)?)?|sucesso|extended|estendid[oa])\b/i;
const truthy = (v) => v === true || v === 1 || /^(true|ok|success|sucesso|status_success|renewed|1)$/i.test(String(v ?? ""));
const falsy = (v) => v === false || v === 0 || /^(false|error|erro|fail|failed|status_failure|status_no_permissions|status_invalid.*|0)$/i.test(String(v ?? ""));

/**
 * Lê a resposta do painel: "yes" (disse que renovou), "no" (recusou) ou "unclear" (respondeu sem dizer).
 * `username` é o da linha: se vier usuário e senha de OUTRA linha, o painel criou um teste em vez de renovar.
 */
export function readRenewAnswer({ status, text }, username) {
  const raw = String(text ?? "").trim();
  const said = panelSays(raw);
  if (status >= 400) return { answer: "no", said };
  if (/^\s*(<!doctype|<html)/i.test(raw)) return { answer: "no", said: "o endereço abriu uma página, não uma API" };
  const made = parseCredentials(raw);
  if (made?.username && made.password && String(made.username).toLowerCase() !== String(username).toLowerCase())
    return { answer: "no", said: `o link criou outro usuário (${made.username}) em vez de renovar`, wrongLink: true };
  let j = null; try { j = JSON.parse(raw); } catch { /* texto */ }
  if (Array.isArray(j)) j = j[0] ?? null;
  if (j && typeof j === "object") {
    const flags = [j.success, j.result, j.status, j.ok, j.renewed].filter((v) => v !== undefined && v !== null && typeof v !== "object");
    if (flags.some(falsy) || (j.error && !truthy(j.success))) return { answer: "no", said };
    if (flags.some(truthy)) return { answer: "yes", said };
  } else if (j === true || /^(ok|true|1|success|sucesso)$/i.test(raw)) return { answer: "yes", said };
  const msg = said || raw.slice(0, 300);
  if (NO.test(msg)) return { answer: "no", said };
  if (YES.test(msg)) return { answer: "yes", said };
  return { answer: "unclear", said };
}
