#!/usr/bin/env node
/*
 * Mapeia um painel Sigma para a integração por usuário e senha.
 *
 *   node scripts/mapear-sigma.mjs
 *   node scripts/mapear-sigma.mjs --teste-login     (só responde se o painel aceita entrar com usuário e senha, sem captcha)
 *
 * Pergunta o endereço, o usuário e a senha e gera um arquivo sigma-mapa-*.json. O que ele faz, nesta ordem:
 *   1. lê a tela do painel e os arquivos JavaScript dela, e anota as rotas que o próprio painel usa;
 *   2. entra com o seu usuário e senha, pelo mesmo caminho da tela de login;
 *   3. chama SÓ rotas de leitura (GET) e anota o formato da resposta, sem os valores;
 *   4. encerra a sessão.
 *
 * O que ele NÃO faz: não cria, não renova, não edita e não apaga nada (essas rotas são só anotadas a partir do JavaScript, nunca
 * chamadas); não contorna captcha nem bloqueio: se o painel pedir, para e avisa. A senha não é gravada, e o arquivo sai sem senha,
 * usuário, token, endereço do painel ou dados de clientes. Não precisa instalar nada (Node 18 ou mais novo).
 */
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const UA = "DeltaTV-Mapeador/1.0";
const MAX_JS = 500, MAX_JS_BYTES = 60 * 1024 * 1024, MAX_READS = 90, PAUSE = Number(process.env.SIGMA_PAUSA ?? 500), MAX_LOGINS = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (t) => console.log(t);
class Stop extends Error {}

/* ---------- rotas dentro do JavaScript ---------- */
const VERBS = "get|post|put|patch|delete";
const CALL = new RegExp(`(?:(?<![\\w$.])([\\w$]{1,40}(?:\\.[\\w$]{1,40}){0,5})|\\))\\.(${VERBS})\\(\\s*(["'\`])((?:\\\\.|(?!\\3)[^\\\\\\n]){0,300})\\3`, "g");
const OBJ = new RegExp(`(?:url|path|endpoint)\\s*:\\s*(["'\`])((?:\\\\.|(?!\\1)[^\\\\\\n]){2,200})\\1`, "g");
const LITERAL = /(["'`])(\/?api\/[A-Za-z0-9_\-./${}?=&]{2,160})\1/g;
/** Fontes e imagens embutidas (textos enormes sem espaço) não têm rota e deixavam a leitura lenta a ponto de travar. */
const light = (js) => js.replace(/[A-Za-z0-9+/=_-]{400,}/g, "~");
/** `/customers/${e.id}/renew` vira /customers/{id}/renew. */
export const plainPath = (raw) => raw.replace(/\$\{((?:[^{}]|\{[^{}]*\})*)\}/g, (_, x) => `{${(x.match(/([A-Za-z_]\w{1,})\W*$/) || [, "x"])[1]}}`).replace(/\\u002F|\\\//g, "/");
const okPath = (p) => /^(https?:\/\/[^/]+)?\/?[A-Za-z][\w\-./{}?=&:%,[\]]*$/.test(p) && !/\.(js|css|png|svg|jpe?g|webp|woff2?|json|vue|ico|mp[34])(\?|$)/i.test(p) && !/\.\.\//.test(p);
export function routesIn(source) {
  const js = light(source);
  const found = [], calls = [...js.matchAll(CALL)].map((m) => ({ who: m[1] ?? "()", method: m[2].toUpperCase(), path: plainPath(m[4]), at: m.index, end: m.index + m[0].length })).filter((c) => okPath(c.path));
  const clients = new Set(calls.filter((c) => c.path.includes("/")).map((c) => c.who)); // Map.get("x") não é rota: só vale quem também chama algo com barra
  for (const c of calls) if (c.path.includes("/") || clients.has(c.who)) found.push({ method: c.method, path: c.path, near: js.slice(Math.max(0, c.at - 260), c.end + 260) });
  for (const m of js.matchAll(OBJ)) {
    const path = plainPath(m[2]), near = js.slice(Math.max(0, m.index - 160), m.index + m[0].length + 260), verb = near.match(new RegExp(`method\\s*:\\s*["'\`](${VERBS})["'\`]`, "i"));
    if (verb && path.includes("/") && okPath(path)) found.push({ method: verb[1].toUpperCase(), path, near });
  }
  for (const m of js.matchAll(LITERAL)) { const path = plainPath(m[2]); if (okPath(path)) found.push({ method: "?", path, near: js.slice(Math.max(0, m.index - 160), m.index + m[0].length + 200) }); }
  return found;
}
/** Outros arquivos citados por este: import("./x.js"), "assets/x.js", chunks do Vite e do webpack. */
export const scriptsIn = (text, base) => [...new Set([...light(text).matchAll(/["'`(=]\s*((?:https?:\/\/|\.{0,2}\/)?[\w\-./@~%]{1,200}\.m?js)(?:\?[\w=.&-]*)?\s*["'`)>]/g)].flatMap((m) => {
  const raw = m[1], root = new URL(base).origin;
  return (/^(https?:|\/|\.)/.test(raw) ? [raw] : [`/${raw}`, `./${raw}`]).map((x) => { try { return new URL(x, base).href; } catch { return ""; } }).filter((u) => u.startsWith(root));
}))];

/* ---------- formato da resposta, sem os valores ---------- */
const ENUM = /^[A-Z][A-Z_]{1,24}$/;
const KEEP = /^(status|type|role|unit|duration_in|is_\w+|currency|locale|lang\w*|theme|event|method|message|error)$/i;
const SECRET = /^id$|_id$|Id$|code|city|cidade|pass|senha|token|secret|key|hash|cookie|session|mail|phone|whats|telegram|name|nome|user|login|document|cpf|cnpj|address|url|dns|host|domain|ip\b|note|obs/i;
export function shape(v, key = "", depth = 0) {
  if (v === null) return null;
  if (Array.isArray(v)) return v.length ? { "[lista]": v.length, item: depth > 6 ? "…" : shape(merge(v.slice(0, 20)), key, depth + 1) } : [];
  if (typeof v === "object") {
    const keys = Object.keys(v);
    if (keys.length > 12 && keys.every((k) => /^[\d-]+$|^[A-Za-z0-9]{8,}$/.test(k))) return { "{por id}": keys.length, item: shape(v[keys[0]], key, depth + 1) };
    return depth > 6 ? "…" : Object.fromEntries(keys.slice(0, 120).map((k) => [k, shape(v[k], k, depth + 1)]));
  }
  if (typeof v === "boolean") return `sim/não (${v})`;
  if (typeof v === "number") return Number.isInteger(v) ? "número inteiro" : "número com vírgula";
  const s = String(v);
  if (!s) return "texto vazio";
  if (/^\d{4}-\d\d-\d\d([T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?)?$/.test(s)) return `data (${s.replace(/\d/g, "0")})`;
  if (!SECRET.test(key) && (ENUM.test(s) || (KEEP.test(key) && s.length <= 40 && /^[\w .-]+$/.test(s)))) return `texto "${s}"`;
  if (/^https?:\/\//.test(s)) return "endereço (url)";
  if (/^\d+$/.test(s)) return `texto só de números (${s.length})`;
  return `texto (${s.length}${/^[A-Za-z0-9]+$/.test(s) ? ", sem espaço" : ""})`;
}
/** Junta os itens de uma lista, para o campo vazio num cliente aparecer se outro tiver. */
function merge(rows) {
  if (!rows.every((r) => r && typeof r === "object" && !Array.isArray(r))) return rows[0];
  const out = {};
  for (const r of rows) for (const [k, v] of Object.entries(r)) if (!(k in out) || out[k] === null || out[k] === "" || (Array.isArray(out[k]) && !out[k].length)) out[k] = v;
  return out;
}

/* ---------- conversa com o painel ---------- */
export function client(origin) {
  const jar = new Map(); let bearer = "";
  const hosts = new Set([new URL(origin).origin]);
  const go = async (method, url, body) => {
    const u = new URL(url, origin);
    if (!hosts.has(u.origin)) throw new Stop(`Endereço fora do painel: ${u.host}. Parei por segurança.`);
    const xsrf = jar.get("XSRF-TOKEN");
    const headers = { "user-agent": UA, accept: body !== undefined || u.pathname.includes("/api") ? "application/json" : "*/*", ...(body !== undefined ? { "content-type": "application/json" } : {}), "x-requested-with": "XMLHttpRequest", referer: `${origin}/`, origin,
      ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}), ...(xsrf ? { "x-xsrf-token": decodeURIComponent(xsrf) } : {}), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) };
    const res = await fetch(u, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(25_000) });
    for (const c of res.headers.getSetCookie?.() ?? []) { const [pair] = c.split(";"); const i = pair.indexOf("="); if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1)); }
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* página */ }
    return { status: res.status, headers: res.headers, text, json, location: res.headers.get("location"), url: u.href };
  };
  return { go, jar, allow: (h) => hosts.add(new URL(h).origin), setBearer: (t) => { bearer = t; }, secrets: () => [bearer, ...jar.values()].filter((x) => x && x.length > 7) };
}
const challenged = (r) => r.headers.get("cf-mitigated") === "challenge" || (/just a moment|cf-challenge|challenge-platform|attention required/i.test(r.text.slice(0, 6000)) && [403, 429, 503].includes(r.status));
const captchaIn = (t) => [["Cloudflare Turnstile", /challenges\.cloudflare\.com\/turnstile/i], ["reCAPTCHA", /google\.com\/recaptcha|recaptcha\/api\.js|recaptcha\.net/i], ["hCaptcha", /hcaptcha\.com/i], ["Cap (prova de trabalho)", /cap-token|\/api\/cap\//i]].filter(([, re]) => re.test(t)).map(([n]) => n);
const tokenIn = (j, depth = 0) => {
  if (!j || typeof j !== "object" || depth > 4) return "";
  for (const k of ["token", "access_token", "accessToken", "auth_token", "jwt", "plainTextToken"]) if (typeof j[k] === "string" && j[k].length > 15) return j[k];
  for (const v of Object.values(j)) { const t = tokenIn(v, depth + 1); if (t) return t; }
  return "";
};

/* ---------- mapeamento ---------- */
const RISKY = /refresh|log-?out|sign-?out|delete|destroy|remove|export|download|backup|imperson|login-?as|regenerat|rotate|reset|renew|renov|send|enviar|sync|reboot|restart|kill|disconnect|clear|purge|test|run|exec|approve|cancel|pay|checkout|charge|webhook|callback|oauth|redirect|verify|confirm|generate|trial|qr-?code|connect/i;
const KNOWN = ["/auth/me", "/me", "/user", "/customers", "/packages", "/servers", "/resellers", "/dns", "/templates", "/dashboard", "/settings"];
const wanted = (p) => /customer|client|package|server|reseller|\/me\b|auth|user|credit|dns|template|dashboard|profile|setting/i.test(p);

export async function mapear({ address, username, password, askCode = async () => "", confirm = async () => false, log = say, onlyLogin = false }) {
  const start = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`), origin = start.origin;
  const c = client(origin), report = { versao: 1, gerado: new Date().toISOString(), painel: { https: start.protocol === "https:" }, avisos: [], login: {}, leitura: [], rotas: [] };
  const warn = (t) => { report.avisos.push(t); log(`  ! ${t}`); };

  if (!onlyLogin) log("\n1/4 Lendo a tela do painel...");
  let page = await c.go("GET", start.pathname && start.pathname !== "/" ? `${origin}${start.pathname}` : `${origin}/`), at = page.url;
  for (let i = 0; i < 5 && page.status >= 300 && page.status < 400 && page.location; i += 1) { at = new URL(page.location, at).href; if (new URL(at).origin !== origin) throw new Stop(`O endereço manda para outro site (${new URL(at).host}). Rode de novo com esse endereço.`); page = await c.go("GET", at); }
  if (challenged(page)) throw new Stop("O painel está atrás de uma verificação do Cloudflare, que não deixa programas entrarem. Não dá para integrar por usuário e senha neste endereço; use o token da API de Revenda.");
  if (page.status >= 400) throw new Stop(`O painel respondeu HTTP ${page.status}. Confira o endereço.`);
  report.painel.servidor = page.headers.get("server"); report.painel.titulo = /sigma/i.test(page.text) ? "cita Sigma" : "não cita Sigma";
  const queue = onlyLogin ? [] : scriptsIn(page.text, at), seen = new Set(queue), files = [{ url: at, text: page.text }]; let bytes = 0;
  while (queue.length && files.length < MAX_JS && bytes < MAX_JS_BYTES) {
    const batch = await Promise.all(queue.splice(0, 6).map((u) => c.go("GET", u).catch(() => null)));
    for (const r of batch) {
      if (!r || r.status !== 200 || /^\s*</.test(r.text)) continue; // página no lugar do arquivo: chute de endereço errado
      files.push(r); bytes += r.text.length;
      for (const u of scriptsIn(r.text, r.url)) if (!seen.has(u)) { seen.add(u); queue.push(u); }
    }
  }
  const everything = files.map((f) => light(f.text)).join("\n");
  const captchas = captchaIn(everything); report.painel.captchaNoCodigo = captchas;
  const map = new Map();
  for (const f of files) for (const r of routesIn(f.text)) { const k = `${r.method} ${r.path}`; if (!map.has(k)) map.set(k, { ...r, vezes: 0 }); map.get(k).vezes += 1; }
  for (const [k, r] of [...map]) if (r.method === "?" && [...map.values()].some((x) => x.method !== "?" && (x.path === r.path || `/api${x.path}` === r.path || `api${x.path}` === r.path))) map.delete(k);
  const routes = [...map.values()].sort((a, b) => a.path.localeCompare(b.path));
  const bases = [...new Set([...everything.matchAll(/(?:baseURL|baseUrl|apiUrl|API_URL)["']?\s*[:=]\s*["'`]([^"'`\s]{1,200})["'`]/g)].map((m) => m[1]))];
  report.painel.arquivosLidos = files.length - 1; report.painel.prefixos = bases.map((b) => (/^https?:/.test(b) ? `(outro endereço)${new URL(b).pathname}` : b));
  report.painel.csrf = /sanctum\/csrf-cookie/.test(everything);
  if (!onlyLogin) log(`  ${files.length - 1} arquivo(s) lido(s), ${routes.length} rota(s) encontrada(s).`);
  if (!routes.length && !onlyLogin) warn("Não achei rotas no JavaScript do painel; sigo com os caminhos mais comuns.");

  let api = origin;
  const outside = bases.filter((b) => /^https?:\/\//.test(b) && new URL(b).origin !== origin && /api/i.test(b));
  if (outside.length) { const h = new URL(outside[0]); if (await confirm(`O painel usa outro endereço para os dados: ${h.host}. Pode enviar o seu usuário e senha para ele?`)) { c.allow(h.origin); api = h.origin; } else warn("O painel usa outro endereço para os dados e ele não foi liberado."); }
  const prefixes = [...new Set([...bases.map((b) => { try { return new URL(b, api).pathname.replace(/\/+$/, ""); } catch { return ""; } }), "/api", ""])];
  const full = (path, prefix) => { const p = path.startsWith("/") ? path : `/${path}`; return `${api}${prefix && !p.startsWith(`${prefix}/`) ? prefix : ""}${p}`; };

  log(onlyLogin ? "\nTentando entrar só com usuário e senha..." : "2/4 Entrando com o seu usuário...");
  const loginRoutes = [...new Set([...routes.filter((r) => ["POST", "?"].includes(r.method) && /(^|\/)(log-?in|sign-?in|authenticate)$/i.test(r.path)).map((r) => r.path), "/auth/login", "/login"])];
  let tries = 0, inside = null, prefix = "", locked = null;
  if (report.painel.csrf) await c.go("GET", `${api}/sanctum/csrf-cookie`).catch(() => null);
  search: for (const path of loginRoutes) for (const pre of prefixes) {
    let body = { username, password }, code = false;
    while (tries < MAX_LOGINS) {
      const r = await c.go("POST", full(path, pre), body);
      if ([404, 405].includes(r.status) || (r.status < 400 && !r.json)) break; // não é aqui: não conta como tentativa
      tries += 1;
      const said = JSON.stringify(r.json ?? r.text.slice(0, 300)), fields = Object.keys(r.json?.errors ?? {}), rotaLogin = new URL(full(path, pre)).pathname;
      Object.assign(report.login, { rota: rotaLogin, tentativas: tries, status: r.status, camposEnviados: Object.keys(body), camposRecusados: fields, resposta: shape(r.json) });
      if (challenged(r)) { locked = "O Cloudflare bloqueou o login feito por programa. Use o token da API de Revenda."; break search; }
      if (r.status === 429) { locked = "O painel pediu para esperar (muitas tentativas). Tente de novo em alguns minutos."; break search; }
      if (/captcha|turnstile|cap-token|not.a.robot/i.test(said) && r.status >= 400) { report.login.exigeCaptcha = true; locked = "O painel pediu a verificação de captcha no login, então parei. Mande o arquivo mesmo assim: ele mostra o que a tela de login envia."; break search; }
      if (!code && /two.?factor|2fa|otp|authenticator|duas etapas/i.test(said) && !(tokenIn(r.json) && r.status < 300 && !/required/i.test(said))) {
        const digits = (await askCode()).trim(); report.login.duasEtapas = true;
        if (!digits) { locked = "A conta usa verificação em duas etapas e o código não foi informado."; break search; }
        body = { ...body, [fields.find((f) => /code|otp|token/i.test(f)) || "twofactor_code"]: digits }; code = true; continue;
      }
      if (r.status === 419 && !report.painel.csrf) { report.painel.csrf = true; await c.go("GET", `${api}/sanctum/csrf-cookie`).catch(() => null); continue; }
      if (r.status === 422 && fields.includes("email") && !body.email) { body = { email: username, password }; continue; }
      const token = tokenIn(r.json);
      if (r.status < 300 && (token || c.jar.size)) { if (token) c.setBearer(token); report.login.sessao = token ? "token (Authorization: Bearer)" : "cookie"; report.login.ok = true; inside = r; prefix = pre; break search; }
      locked = `O painel não aceitou o login (HTTP ${r.status}). ${String(r.json?.message ?? "").slice(0, 160)}`; break search; // senha errada: não insiste, para não travar a conta
    }
  }
  if (!inside) warn(locked || "Não achei a rota de login. O mapa vai só com as rotas lidas do JavaScript.");
  else if (onlyLogin) await c.go("POST", full("/auth/logout", prefix), {}).catch(() => null);
  else {
    log("  Entrou.");
    log("3/4 Lendo as rotas de consulta (nada é alterado)...");
    const reads = [...new Set([...KNOWN, ...routes.filter((r) => ["GET", "?"].includes(r.method)).map((r) => r.path.split("?")[0])])].filter((p) => !RISKY.test(p) && !/^https?:/.test(p)).sort((a, b) => Number(wanted(b)) - Number(wanted(a)));
    const ids = {}, done = new Set(); let slow = false;
    const read = async (path, real = path, query = "") => {
      const url = full(real, prefix) + query, key = url.replace(/\?.*/, "") + query;
      if (done.has(key) || report.leitura.length >= MAX_READS || slow) return null;
      done.add(key); await sleep(PAUSE);
      const r = await c.go("GET", url).catch(() => null);
      if (!r) return null;
      if (r.status === 429) { slow = true; warn("O painel pediu para esperar; parei as leituras aqui."); return null; }
      if (!r.json) return null; // página do painel, não é dado
      report.leitura.push({ rota: `${full(path, prefix).replace(api, "")}${query}`, status: r.status, formato: shape(r.json) });
      return r.status < 300 ? r.json : null;
    };
    for (const path of reads.filter((p) => !p.includes("{"))) {
      const j = await read(path), rows = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : Array.isArray(j?.data?.data) ? j.data.data : [];
      const id = rows.find((x) => x && typeof x === "object" && x.id != null)?.id, name = path.split("/").filter(Boolean).pop();
      if (id != null && name) ids[name] = id;
      if (rows.length && /customers?$/.test(path)) await read(path, path, "?page=1&perPage=2"); // como o painel pagina
    }
    for (const path of reads.filter((p) => (p.match(/\{/g) || []).length === 1)) { const owner = path.slice(0, path.indexOf("{")).split("/").filter(Boolean).pop(); if (ids[owner] != null) await read(path, path.replace(/\{[^}]*\}/, encodeURIComponent(ids[owner]))); }
    log(`  ${report.leitura.length} consulta(s) anotada(s).`);
    const out = routes.find((r) => r.method === "POST" && /log-?out$/i.test(r.path));
    if (out) await c.go("POST", full(out.path, prefix), {}).catch(() => null);
  }
  report.rotas = routes.map(({ method, path, near, vezes }) => ({ metodo: method, rota: path, vezes, chamada: ["GET", "?"].includes(method) ? undefined : "não chamada, só lida do código", trecho: near.replace(/\s+/g, " ").slice(0, 560) }));
  return { report: clean(report, { origin, api, username, password, secrets: c.secrets() }), ok: Boolean(inside), routes: routes.length };
}

/** Última peneira: nada que identifique a conta ou o painel sai no arquivo. */
export function clean(report, { origin, api = origin, username, password, secrets = [] }) {
  let text = JSON.stringify(report, null, 1);
  const hide = [[origin, "<painel>"], [api, "<painel>"], [new URL(origin).host, "<painel>"], [new URL(api).host, "<painel>"], [password, "<senha>"], [username, "<usuario>"], ...secrets.map((s) => [s, "<token>"])];
  for (const [value, mark] of hide.filter(([v]) => v && v.length > 2).sort((a, b) => b[0].length - a[0].length)) for (const v of new Set([value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)])) text = text.split(v).join(mark);
  text = text.replace(/[\w.+-]{1,64}@[\w-]{1,64}\.[\w.]{2,40}/g, "<email>").replace(/eyJ[\w-]{10,}\.[\w-]+\.[\w-]*/g, "<token>");
  return JSON.parse(text);
}

/* ---------- perguntas na tela ---------- */
function ask(question, hidden = false) {
  return new Promise((done) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
    if (hidden) { let shown = false; rl._writeToOutput = (s) => { if (!shown) { process.stdout.write(s); shown = true; } }; } // não mostra a senha enquanto digita
    rl.question(question, (a) => { rl.close(); if (hidden) process.stdout.write("\n"); done(a); });
  });
}
async function main() {
  say("Mapeador do painel Sigma. Só faz leitura: não cria, não renova e não apaga nada.\n");
  const address = (await ask("Endereço do painel (ex.: https://meupainel.sigmab.pro): ")).trim(), username = (await ask("Usuário: ")).trim(), password = await ask("Senha (não aparece enquanto digita): ", true);
  if (!address || !username || !password) throw new Stop("Preencha o endereço, o usuário e a senha.");
  const onlyLogin = process.argv.includes("--teste-login");
  const { report, ok, routes } = await mapear({ onlyLogin, address, username, password, askCode: () => ask("Código da verificação em duas etapas: "), confirm: async (q) => /^s/i.test(await ask(`${q} (s/n) `)) });
  if (onlyLogin) {
    say(ok ? "\nRESULTADO: ENTROU. Este painel aceita usuário e senha, sem captcha."
      : report.login.exigeCaptcha ? "\nRESULTADO: PEDIU CAPTCHA. Este painel não aceita entrar só com usuário e senha."
        : `\nRESULTADO: NÃO ENTROU (${report.login.status ? `HTTP ${report.login.status}` : "não achei a tela de login"}). Confira o usuário e a senha antes de repetir.`);
    say(`Resposta do painel: ${JSON.stringify({ status: report.login.status, pede: report.login.camposRecusados ?? [], aviso: report.avisos[0] ?? "" })}\nMande essas duas linhas no chat.`);
    return;
  }
  const file = resolve(`sigma-mapa-${new Date().toISOString().slice(0, 16).replace(/\D/g, "")}.json`);
  writeFileSync(file, JSON.stringify(report, null, 1), { mode: 0o600 });
  say(`4/4 Pronto${ok ? "" : ", mas sem entrar na conta"}: ${routes} rota(s) no mapa.\n\nArquivo: ${file}\nMande esse arquivo no chat. Ele não tem a sua senha, usuário, token, endereço nem dados de clientes.`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => { console.error(`\n${e instanceof Stop ? e.message : `Não deu certo: ${e.cause?.code || e.message}`}`); process.exitCode = 1; });
