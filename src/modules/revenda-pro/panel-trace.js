/*
 * Anota as chamadas feitas a um painel IPTV durante o teste de integração, para o relatório. Fora do teste não faz nada.
 * Entra só o necessário para entender um erro: método, caminho sem identificadores, NOMES dos campos e a mensagem de recusa.
 * Nunca entram valores: senha, token, usuário, endereço do painel ou dados de clientes.
 */
import { AsyncLocalStorage } from "node:async_hooks";
const store = new AsyncLocalStorage();
const MAX = 12;

/** Executa `fn` anotando as chamadas. `hide`: textos que não podem aparecer. Devolve { result | error, calls }. */
export async function traced(cfg, hide, fn) {
  const run = { cfg, hide: hide.filter((x) => x && String(x).length >= 3).map(String).sort((a, b) => b.length - a.length), calls: [] };
  const out = await store.run(run, () => fn().then((result) => ({ result }), (error) => ({ error })));
  return { ...out, calls: run.calls };
}
export function scrub(text, hide = []) {
  let t = String(text ?? "").slice(0, 600);
  for (const s of hide) t = t.split(s).join("•••");
  return t.replace(/https?:\/\/[^\s"'<>]+/gi, "(endereço)").replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "(e-mail)").replace(/\+?\d[\d\s().-]{6,}\d/g, "(número)")
    .replace(/((?:senha|password|pass|pwd|api_key|token|secret)["']?\s*[:=]\s*["']?)[^\s"',&<]+/gi, "$1•••").slice(0, 220);
}
/** /customers/aB3xY/renew vira /customers/{x}/renew: só ficam palavras comuns de rota. */
function pathOf(url, cfg) {
  const u = new URL(url); let base = ""; try { base = new URL(cfg.url).pathname.replace(/\/+$/, ""); } catch { /* endereço com variáveis */ }
  const path = base && u.pathname.startsWith(base) ? u.pathname.slice(base.length) : u.pathname; let after = "";
  const parts = path.split("/").filter(Boolean).map((p) => { const keep = after !== "by-username" && !(after === "customers" && p !== "by-username") && (/^[a-z]+([_-][a-z]+)*(\.php)?$/.test(p) || /^v\d$/.test(p)) && p.length <= 24; after = p; return keep ? p : "{x}"; });
  const keys = [...new Set([...u.searchParams.keys()])].filter((k) => /^[a-z_]\w{0,30}$/i.test(k));
  return `/${parts.join("/")}${keys.length ? `?${keys.join("&")}` : ""}`;
}
const names = (o) => Object.keys(o).filter((k) => /^[a-z][a-z_]{1,40}$/i.test(k) && !/[a-z][A-Z].*\d/.test(k)).slice(0, 45);
function fieldsOf(json) {
  if (Array.isArray(json)) return json[0] && typeof json[0] === "object" ? [`[${json.length}]`, ...names(json[0])] : [`[${json.length}]`];
  if (!json || typeof json !== "object") return [];
  const top = names(json); const list = Object.entries(json).find(([, v]) => Array.isArray(v) && v[0] && typeof v[0] === "object");
  if (list) return [...top, `${names({ [list[0]]: 1 })[0] || "lista"}[${list[1].length}]: ${names(list[1][0]).join(" ")}`];
  return json.data && typeof json.data === "object" && !Array.isArray(json.data) ? [...top, `data: ${names(json.data).join(" ")}`] : top;
}
/** Chamado por request(): espera a resposta e anota, sem mudar nada nela. */
export function trace({ method, url, body, label = "" }, promise) {
  const run = store.getStore(); if (!run) return promise;
  const at = Date.now();
  const note = (extra) => { try { if (run.calls.length < MAX) run.calls.push({ method, path: label ? `/${label}` : pathOf(url, run.cfg), ms: Date.now() - at, ...extra }); } catch { /* o relatório nunca atrapalha a chamada */ } };
  let sent = []; try { sent = names(JSON.parse(body)); } catch { /* sem corpo JSON */ }
  return promise.then((res) => {
    let json = null; try { json = JSON.parse(res.text); } catch { /* página */ }
    const said = res.status >= 400 ? scrub(json && typeof json === "object" ? Object.values(json.errors || {}).flat()[0] || json.message || json.error || "" : "", run.hide) : "";
    note({ status: res.status, sent, fields: json && typeof json === "object" ? fieldsOf(json) : [res.text ? "(página, não é API)" : "(vazio)"], refused: res.status >= 400 && json?.errors && !Array.isArray(json.errors) ? Object.keys(json.errors).filter((k) => /^[\w.-]{1,40}$/.test(k)).slice(0, 10) : [], said });
    return res;
  }, (e) => { note({ status: 0, sent, fields: [], refused: [], said: scrub(e?.message, run.hide) }); throw e; });
}
