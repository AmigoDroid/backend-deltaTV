/*
 * Mapa do painel Sigma pelo navegador, para a integração do DeltaTV por usuário e senha.
 *
 * Como usar (no computador, Chrome ou Edge):
 *   1. Abra o Sigma e SAIA da conta, para ficar na tela de login.
 *   2. Aperte F12, abra a aba "Console", cole este arquivo inteiro e aperte Enter.
 *   3. Aparece uma caixinha no canto. Entre na conta normalmente e siga o que ela pede.
 *   4. Clique em "Gerar mapa" e mande no chat o arquivo que baixar.
 *
 * Ele só observa o que o painel faz e lê consultas. Não cria, não renova, não edita e não apaga nada. Não envia nada para fora:
 * o arquivo é gerado no seu computador, sem senha, usuário, token, endereço do painel ou dados de clientes.
 */
(() => {
if (window.__deltaMapa) { window.__deltaMapa.show(); return; }
const STORE = "__delta_mapa", PAUSE = 250, MAX_READS = 60, MAX_JS = 400, WAIT = 12_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/* ---------- rotas dentro do JavaScript ---------- */
const VERBS = "get|post|put|patch|delete";
const CALL = new RegExp(`(?:(?<![\\w$.])([\\w$]{1,40}(?:\\.[\\w$]{1,40}){0,5})|\\))\\.(${VERBS})\\(\\s*(["'\`])((?:\\\\.|(?!\\3)[^\\\\\\n]){0,300})\\3`, "g");
const OBJ = new RegExp(`(?:url|path|endpoint)\\s*:\\s*(["'\`])((?:\\\\.|(?!\\1)[^\\\\\\n]){2,200})\\1`, "g");
const LITERAL = /(["'`])(\/?api\/[A-Za-z0-9_\-./${}?=&]{2,160})\1/g;
/** Fontes e imagens embutidas (textos enormes sem espaço) não têm rota e deixavam a leitura lenta a ponto de travar. */
const light = (js) => js.replace(/[A-Za-z0-9+/=_-]{400,}/g, "~");
/** `/customers/${e.id}/renew` vira /customers/{id}/renew. */
const plainPath = (raw) => raw.replace(/\$\{((?:[^{}]|\{[^{}]*\})*)\}/g, (_, x) => `{${(x.match(/([A-Za-z_]\w{1,})\W*$/) || [, "x"])[1]}}`).replace(/\\u002F|\\\//g, "/");
const okPath = (p) => /^(https?:\/\/[^/]+)?\/?[A-Za-z][\w\-./{}?=&:%,[\]]*$/.test(p) && !/\.(js|css|png|svg|jpe?g|webp|woff2?|json|vue|ico|mp[34])(\?|$)/i.test(p) && !/\.\.\//.test(p);
function routesIn(source) {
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
const scriptsIn = (text, base) => [...new Set([...light(text).matchAll(/["'`(=]\s*((?:https?:\/\/|\.{0,2}\/)?[\w\-./@~%]{1,200}\.m?js)(?:\?[\w=.&-]*)?\s*["'`)>]/g)].flatMap((m) => {
  const raw = m[1], root = new URL(base).origin;
  return (/^(https?:|\/|\.)/.test(raw) ? [raw] : [`/${raw}`, `./${raw}`]).map((x) => { try { return new URL(x, base).href; } catch { return ""; } }).filter((u) => u.startsWith(root));
}))];

/* ---------- formato da resposta, sem os valores ---------- */
const ENUM = /^[A-Z][A-Z_]{1,24}$/;
const KEEP = /^(status|type|role|unit|duration_in|is_\w+|currency|locale|lang\w*|theme|event|method|message|error)$/i;
const SECRET = /^id$|_id$|Id$|code|city|cidade|pass|senha|token|secret|key|hash|cookie|session|mail|phone|whats|telegram|name|nome|user|login|document|cpf|cnpj|address|url|dns|host|domain|ip\b|note|obs/i;
function shape(v, key = "", depth = 0) {
  if (v === null) return null;
  if (Array.isArray(v)) return v.length ? { "[lista]": v.length, item: depth > 6 ? "…" : shape(merge(v.slice(0, 20)), key, depth + 1) } : [];
  if (typeof v === "object") {
    const keys = Object.keys(v);
    if (keys.length > 12 && keys.every((k) => /^[\d-]+$|^[A-Za-z0-9]{8,}$/.test(k))) return { "{por id}": keys.length, item: shape(v[keys[0]], key, depth + 1) };
    return depth > 6 ? "…" : Object.fromEntries(keys.slice(0, 120).map((k) => [k, shape(v[k], k, depth + 1)]));
  }
  if (typeof v === "boolean") return `sim/não (${v})`;
  if (typeof v === "number") return Number.isInteger(v) ? "número inteiro" : "número com vírgula";
  if (/pass|senha|secret/i.test(key)) return "(escondido)";
  const s = String(v);
  if (/captcha/i.test(key)) return s.length <= 30 ? `texto "${s}"` : `texto (${s.length})`;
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

const RISKY = /refresh|log-?out|sign-?out|delete|destroy|remove|export|download|backup|imperson|login-?as|regenerat|rotate|reset|renew|renov|send|enviar|sync|reboot|restart|kill|disconnect|clear|purge|test|run|exec|approve|cancel|pay|checkout|charge|webhook|callback|oauth|redirect|verify|confirm|generate|trial|qr-?code|connect/i;
const KNOWN = ["/auth/me", "/me", "/user", "/customers", "/packages", "/servers", "/resellers", "/dns", "/templates", "/dashboard", "/settings"];

/* ---------- observa o que o painel chama ---------- */
let seen = {}; try { seen = JSON.parse(sessionStorage.getItem(STORE) || "{}"); } catch { /* começa do zero */ }
const save = () => { try { sessionStorage.setItem(STORE, JSON.stringify(seen)); } catch { /* sem espaço: segue só na memória */ } };
const auth = {}; const secrets = new Set(); const mine = Symbol("mapa"); let apiOrigin = location.origin;
const parse = (t) => { try { return JSON.parse(t); } catch { return null; } };
function bodyOf(b) {
  if (b == null) return undefined;
  if (typeof b === "string") return parse(b) ?? Object.fromEntries(new URLSearchParams(b));
  if (b instanceof URLSearchParams || b instanceof FormData) return Object.fromEntries([...b].map(([k, v]) => [k, typeof v === "string" ? v : "(arquivo)"]));
  return undefined;
}
function hide(o) { if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { if (typeof v === "string" && /pass|senha|user|login|mail|token/i.test(k) && v.length > 2) secrets.add(v); else hide(v); } }
const roughId = (seg) => /\d/.test(seg) || seg.length > 24 || /@|%/.test(seg) || (/[A-Z]/.test(seg) && /[a-z]/.test(seg) && seg.length > 7);
function note(method, url, headers, body, status, json) {
  const u = new URL(url, location.href);
  if (!json || /\.(js|css|json|png|svg|woff2?)$/.test(u.pathname)) return;
  if (/(^|\/)api(\/|$)/.test(u.pathname) || u.hostname.startsWith("api.")) apiOrigin = u.origin;
  const path = u.pathname.split("/").map((p) => (roughId(p) ? "{id}" : p)).join("/"), sent = bodyOf(body); hide(sent);
  const key = `${method} ${path}`, old = seen[key], good = status < 300;
  if (old && old.status < 300 && !good) return;
  seen[key] = { metodo: method, rota: path, status, vezes: (old?.vezes || 0) + 1, consulta: [...new Set([...(old?.consulta || []), ...u.searchParams.keys()])], cabecalhos: Object.keys(headers), ...(sent ? { enviado: shape(sent) } : {}), resposta: shape(json) };
  save(); draw();
}
const remember = (headers) => { for (const [k, v] of Object.entries(headers)) if (/^(authorization|x-(?!requested)[\w-]+)$/i.test(k)) { auth[k.toLowerCase()] = v; if (v.length > 7) { secrets.add(v); secrets.add(v.replace(/^Bearer\s+/i, "")); } } };

const X = XMLHttpRequest.prototype, real = { open: X.open, send: X.send, header: X.setRequestHeader, fetch: window.fetch };
X.open = function (method, url, ...rest) { this[mine] = { method: String(method).toUpperCase(), url: String(url), headers: {} }; return real.open.call(this, method, url, ...rest); };
X.setRequestHeader = function (k, v) { if (this[mine]) this[mine].headers[k] = String(v); return real.header.call(this, k, v); };
X.send = function (body) {
  const m = this[mine];
  if (m) { remember(m.headers); this.addEventListener("load", () => { try { note(m.method, m.url, m.headers, body, this.status, this.responseType === "" || this.responseType === "text" ? parse(this.responseText) : this.responseType === "json" ? this.response : null); } catch { /* nunca atrapalha o painel */ } }); }
  return real.send.call(this, body);
};
window.fetch = async function (input, init = {}) {
  const res = await real.fetch.apply(this, arguments);
  try {
    const req = input instanceof Request ? input : null, headers = Object.fromEntries(new Headers(init.headers || req?.headers || {})); remember(headers);
    const method = String(init.method || req?.method || "GET").toUpperCase(), copy = res.clone();
    copy.text().then((t) => note(method, req ? req.url : String(input), headers, init.body, res.status, parse(t))).catch(() => {});
  } catch { /* nunca atrapalha o painel */ }
  return res;
};

/* ---------- gerar o mapa ---------- */
const get = (url) => real.fetch.call(window, url, { headers: { accept: "application/json", "x-requested-with": "XMLHttpRequest", ...(new URL(url, location.href).origin === apiOrigin ? auth : {}) }, credentials: "include", signal: AbortSignal.timeout(WAIT) });
async function build(step) {
  const began = Date.now(), late = (ms) => Date.now() - began > ms; // no pior caso o mapa sai com o que já juntou
  const files = [], html = document.documentElement.outerHTML;
  const first = [...[...document.scripts].map((s) => s.src), ...[...document.querySelectorAll("link[rel=modulepreload]")].map((l) => l.href), ...performance.getEntriesByType("resource").map((e) => e.name).filter((n) => /\.m?js(\?|$)/.test(n)), ...scriptsIn(html, location.href)].filter((u) => /^https?:/.test(u));
  const queue = [...new Set(first)], known = new Set(queue), inline = [...document.scripts].filter((s) => !s.src).map((s) => s.textContent).join("\n");
  while (queue.length && files.length < MAX_JS && !late(60_000)) {
    step(`Lendo o código do painel (${files.length})...`);
    for (const r of await Promise.all(queue.splice(0, 6).map(async (u) => { try { const a = await real.fetch.call(window, u, { signal: AbortSignal.timeout(WAIT) }); return a.ok ? { url: a.url || u, text: await a.text() } : null; } catch { return null; } }))) {
      if (!r || /^\s*</.test(r.text)) continue;
      files.push(r); if (new URL(r.url).origin === location.origin) for (const u of scriptsIn(r.text, r.url)) if (!known.has(u)) { known.add(u); queue.push(u); }
    }
  }
  const everything = [inline, ...files.map((f) => light(f.text))].join("\n"), map = new Map();
  step("Procurando as rotas...");
  for (const f of [{ text: inline }, ...files]) { await sleep(0); for (const r of routesIn(f.text)) { const k = `${r.method} ${r.path}`; if (!map.has(k)) map.set(k, { ...r, vezes: 0 }); map.get(k).vezes += 1; } }
  for (const [k, r] of [...map]) if (r.method === "?" && [...map.values()].some((x) => x.method !== "?" && (x.path === r.path || `/api${x.path}` === r.path || `api${x.path}` === r.path))) map.delete(k);
  const routes = [...map.values()].sort((a, b) => a.path.localeCompare(b.path));
  const bases = [...new Set([...everything.matchAll(/(?:baseURL|baseUrl|apiUrl|API_URL)["']?\s*[:=]\s*["'`]([^"'`\s]{1,200})["'`]/g)].map((m) => m[1]))];

  // Consultas que o painel ainda não fez nesta visita. Só GET, só rotas de leitura e devagar.
  const calls = Object.values(seen).filter((c) => c.status < 300), base = calls.map((c) => c.rota).find((p) => /\/api(\/|$)/.test(p)), prefix = base ? base.slice(0, base.indexOf("/api") + 4) : "";
  const full = (p) => { const x = p.startsWith("/") ? p : `/${p}`; return prefix && !x.startsWith(`${prefix}/`) ? prefix + x : x; };
  const extra = [], ids = {}, done = new Set(Object.values(seen).filter((c) => c.metodo === "GET" && c.status < 300).map((c) => c.rota)); let stop = !calls.length;
  const read = async (path, target = path) => {
    if (stop || extra.length >= MAX_READS || late(110_000)) return null;
    await sleep(PAUSE);
    try {
      const r = await get(apiOrigin + target); if (r.status === 429) { stop = true; return null; }
      const j = parse(await r.text()); if (!j) return null;
      if (r.status !== 404) extra.push({ rota: path, status: r.status, formato: shape(j) });
      return r.ok ? j : null;
    } catch { return null; }
  };
  const reads = [...new Set([...KNOWN, ...routes.filter((r) => ["GET", "?"].includes(r.method)).map((r) => r.path.split("?")[0])])].filter((p) => !RISKY.test(p) && !/^https?:/.test(p));
  let turn = 0;
  for (const p of reads.filter((x) => !x.includes("{"))) {
    step(`Lendo consultas (${(turn += 1)} de ${reads.length})...`);
    const again = done.has(full(p)); if (again && !/(customers?|packages?|servers?)$/.test(p)) continue; // já visto: só relê para achar um id
    const j = await read(full(p)), rows = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : Array.isArray(j?.data?.data) ? j.data.data : [];
    const id = rows.find((x) => x && typeof x === "object" && x.id != null)?.id; if (id != null) ids[p.split("/").filter(Boolean).pop()] = id;
  }
  for (const p of reads.filter((x) => (x.match(/\{/g) || []).length === 1)) { const owner = p.slice(0, p.indexOf("{")).split("/").filter(Boolean).pop(); if (ids[owner] != null) await read(full(p), full(p).replace(/\{[^}]*\}/, encodeURIComponent(ids[owner]))); }

  // Pedaço de endereço que não existe no código do painel é dado da conta (id, usuário): sai do arquivo.
  const words = new Set(routes.flatMap((r) => r.path.split(/[/?]/)).concat("api", "v1", "v2", "auth", "login", "me", ""));
  const tidy = (p) => (routes.length > 10 ? p.split("/").map((x) => (words.has(x) || x.startsWith("{") ? x : "{id}")).join("/") : p);
  const entry = Object.values(seen).find((c) => c.metodo === "POST" && /log-?in|sign-?in|auth/i.test(c.rota) && c.status < 300);
  const report = { versao: 2, origem: "navegador", gerado: new Date().toISOString(),
    painel: { https: location.protocol === "https:", arquivosLidos: files.length, apiEmOutroEndereco: apiOrigin !== location.origin, prefixos: bases.map((b) => (/^https?:/.test(b) ? `(endereço)${new URL(b).pathname}` : b)), csrf: /sanctum\/csrf-cookie/.test(everything), xsrf: /XSRF-TOKEN=/.test(document.cookie),
      captchaNoCodigo: [["Cloudflare Turnstile", /challenges\.cloudflare\.com\/turnstile/i], ["reCAPTCHA", /google\.com\/recaptcha|recaptcha\/api\.js|recaptcha\.net/i], ["hCaptcha", /hcaptcha\.com/i], ["Cap (prova de trabalho)", /cap-token|\/api\/cap\//i]].filter(([, re]) => re.test(everything)).map(([n]) => n),
      cabecalhosDaSessao: Object.keys(auth), guardaSessaoEm: [...Object.keys(localStorage), ...Object.keys(sessionStorage)].filter((k) => /token|auth|session|user/i.test(k) && !/\d{4}|@/.test(k)).slice(0, 10) },
    login: entry ? { ...entry, visto: true } : { visto: false },
    usadas: Object.values(seen).map((c) => ({ ...c, rota: tidy(c.rota) })), leitura: extra,
    rotas: routes.map(({ method, path, near, vezes }) => ({ metodo: method, rota: path, vezes, trecho: near.replace(/\s+/g, " ").slice(0, 560) })) };
  return clean(report);
}
function clean(report) {
  let text = JSON.stringify(report, null, 1);
  const marks = [[location.origin, "<painel>"], [apiOrigin, "<painel>"], [location.host, "<painel>"], [new URL(apiOrigin).host, "<painel>"], ...[...secrets].map((s) => [s, "<escondido>"])];
  for (const [value, mark] of marks.filter(([v]) => v && v.length > 3).sort((a, b) => b[0].length - a[0].length)) for (const v of new Set([value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)])) text = text.split(v).join(mark);
  return text.replace(/[\w.+-]{1,64}@[\w-]{1,64}\.[\w.]{2,40}/g, "<email>").replace(/eyJ[\w-]{10,}\.[\w-]+\.[\w-]*/g, "<token>");
}

/* ---------- caixinha na tela ---------- */
const el = (tag, css, text) => { const e = document.createElement(tag); Object.assign(e.style, css); if (text) e.textContent = text; return e; };
const box = el("div", { position: "fixed", right: "16px", bottom: "16px", zIndex: "2147483647", width: "290px", padding: "14px 16px", font: "14px/1.45 system-ui, sans-serif", color: "#fff", background: "#1d1938", border: "1px solid #6d3fe0", borderRadius: "14px", boxShadow: "0 12px 34px rgba(0,0,0,.45)" });
box.id = "delta-mapa";
const list = el("div", { margin: "8px 0", whiteSpace: "pre-line" }), info = el("div", { margin: "0 0 10px", fontSize: "12.5px", color: "#c9c3e6" });
const button = (text, main) => el("button", { cursor: "pointer", font: "600 13.5px system-ui, sans-serif", padding: "8px 14px", marginRight: "8px", border: "0", borderRadius: "999px", color: "#fff", background: main ? "#6d3fe0" : "transparent" }, text);
const go = button("Gerar mapa", true), end = button("Fechar");
box.append(el("b", {}, "Mapa do Sigma para o DeltaTV"), list, info, go, end);
const STEPS = [["Entrar na conta", (k) => /^POST .*(log-?in|sign-?in)/i.test(k)], ["Abrir a lista de clientes", (k) => /^GET .*(customer|client|cliente)s?$/i.test(k)], ["Abrir um cliente para editar", (k) => /^GET .*(customer|client|cliente)s?\/\{id\}/i.test(k)], ["Abrir a janela de renovar (sem confirmar)", null], ["Abrir a janela de criar cliente (sem salvar)", null]];
function draw() {
  const keys = Object.entries(seen).filter(([, c]) => c.status < 300).map(([k]) => k);
  list.textContent = STEPS.map(([t, ok]) => `${ok && keys.some(ok) ? "✅" : "▫️"} ${t}`).join("\n");
  info.textContent = `${keys.length} chamada(s) anotada(s). Fez os passos? Clique em Gerar mapa.`;
}
go.onclick = async () => {
  go.disabled = true; go.style.opacity = ".6";
  try {
    const text = await build((t) => { info.textContent = t; }), a = document.createElement("a");
    window.__deltaMapa.last = text; a.href = URL.createObjectURL(new Blob([text], { type: "application/json" })); a.download = `sigma-mapa-${new Date().toISOString().slice(0, 16).replace(/\D/g, "")}.json`; document.body.append(a); a.click(); a.remove();
    info.textContent = "Pronto! O arquivo sigma-mapa foi baixado (veja em Downloads). Mande ele no chat do DeltaTV.";
  } catch (e) { info.textContent = `Não deu certo: ${e.message}`; }
  go.disabled = false; go.style.opacity = "1";
};
end.onclick = () => { X.open = real.open; X.send = real.send; X.setRequestHeader = real.header; window.fetch = real.fetch; sessionStorage.removeItem(STORE); box.remove(); delete window.__deltaMapa; };
window.__deltaMapa = { show: () => { if (!box.isConnected) document.body.append(box); draw(); }, last: "" };
window.__deltaMapa.show();
console.log("%cMapa do Sigma ligado. Veja a caixinha no canto da tela.", "font-weight:bold;color:#6d3fe0");
})();
