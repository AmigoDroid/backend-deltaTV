/*
 * Painel por API: qualquer painel (Sigma ou outro) que fala direto com a VPS. Recebe os pedidos do panel-sigma.js e traduz para um de dois jeitos:
 *
 *   https://api/deltatv          rota única: POST { acao, painel: { nome, url, usuario, senha }, dados, id_pedido } (contrato em API_PAINEL_DELTATV.md)
 *   https://api/deltatv/{rota}   o mesmo contrato, com uma rota por função
 *
 * O endereço e o token da API são do DeltaTV, um só para todas as revendas (panel-api-server.js). `painel` é o acesso de cada revenda.
 *
 * Dinheiro: só vira "recusado" o que o painel disse com um código conhecido ou um HTTP de recusa. Erro sem explicação é dúvida (500): quem
 * chamou relê o cliente. "Não existe" também só vale quando é certo: um 404 de rota errada não pode fazer o DeltaTV recriar a lista do cliente.
 */
import { createHash, randomUUID } from "node:crypto";
import { AppError } from "../../shared/errors.js";
import { apiServer } from "./panel-api-server.js";
import { sleep } from "./panel-renew.util.js";
import { mask, request } from "./trial-generator.service.js";

const ROUTE = "{rota}";
const test = () => process.env.NODE_ENV === "test";
const wrong = (why) => new AppError(502, "RENEW_PANEL_ANSWER", why);
/** Para o log do DeltaTV, no máximo uma vez por minuto cada. Sem senha, token nem dados de cliente. */
const told = new Map();
function note(detail) {
  if (told.get(detail) > Date.now() - 60_000) return;
  if (told.size > 100) told.clear(); told.set(detail, Date.now()); console.warn(`[painel-api] ${detail}`);
}
/** Falha entre o DeltaTV e a API: a revenda não tem o que corrigir. Ela vê o motivo curto, e o detalhe vai para o log. */
const ours = (why, detail) => { note(detail); return wrong(`${why} Não é a sua senha. Avise o suporte do DeltaTV.`); };
const LISTS = ["clientes", "pacotes", "dns"];
/** Código de erro do contrato → [HTTP, código que o panel-sigma.js já entende]. */
const ERRORS = {
  login_invalido: [401, "login"], token_invalido: [401, "token"], ip_bloqueado: [403, "ip_not_allowed"], sem_permissao: [403, "permission_denied"], saldo_insuficiente: [402, ""], nao_encontrado: [404, ""],
  duplicado: [409, ""], dados_invalidos: [422, ""], acao_desconhecida: [400, ""], painel_desconhecido: [400, ""], limite: [429, ""],
};

/** Pedido do panel-sigma.js → ação do contrato, com os dados dela. */
export function actionOf(method, path, { query = {}, body = null } = {}) {
  const [root, rawId, act] = path.split("/").filter(Boolean); const id = rawId && decodeURIComponent(rawId);
  if (path === "/me") return ["conta", {}];
  if (path === "/me/dns") return ["dns", {}];
  if (path === "/packages") return ["pacotes", query];
  if (root === "customers") {
    if (!id) return method === "GET" ? ["clientes", query] : ["criar", body];
    if (id === "by-username") return ["cliente_por_usuario", { username: decodeURIComponent(act) }];
    const name = { "GET ": "cliente", "PUT ": "editar", "DELETE ": "apagar", "POST renew": "renovar", "PUT package": "trocar_pacote", "PUT connections": "trocar_telas", "PUT toggle-status": "situacao",
      "POST courtesy-days": "cortesia", "POST resync": "sincronizar" }[`${method} ${act || ""}`];
    if (name) return [name, { id, ...(body || {}) }];
  }
  throw new AppError(409, "PANEL_UNSUPPORTED", "Isso não funciona pela API deste painel.");
}
/** Qual sistema é e em qual painel a API deve entrar. Vai no corpo ou em cabeçalho, nunca na URL. */
const panelOf = (cfg) => ({ nome: cfg.panelName, url: cfg.panelUrl, usuario: cfg.userId, senha: cfg.secret });
function build(server, cfg, method, path, { query = {}, body = null }, acao, dados, key) {
  const headers = { accept: "application/json", ...(server.token ? { authorization: `Bearer ${server.token}` } : {}), "content-type": "application/json" };
  const painel = panelOf(cfg);
  if (!server.url.includes(ROUTE)) return { method: "POST", url: server.url, headers, body: JSON.stringify({ acao, painel, dados, id_pedido: key }) };
  headers["x-painel"] = Buffer.from(JSON.stringify(painel)).toString("base64");
  const u = new URL(server.url.replace(ROUTE, path.slice(1).replace(/\/toggle-status$/, "/status")));
  for (const [k, v] of Object.entries(query)) u.searchParams.set(k, String(v));
  return { method, url: u.href, headers: method === "GET" ? headers : { ...headers, "idempotency-key": key }, body: body ? JSON.stringify(body) : null };
}

/* ---------- valores ---------- */
const yes = (v) => v === true || /^(1|yes|true|sim)$/i.test(String(v));
/** Vencimento em segundos, milissegundos, ISO, "2027-01-31 23:59:59" ou "31/01/2027". Sem fuso, vale o de Brasília. */
export function dateOf(v) {
  if (v === null || v === undefined || v === "") return null;
  const s = String(v).trim(); let ms;
  if (/^\d{9,13}$/.test(s)) ms = Number(s) * (s.length > 11 ? 1 : 1000);
  else {
    const iso = s.replace(/^(\d\d)\/(\d\d)\/(\d{4})/, "$3-$2-$1").replace(/^(\d{4}-\d\d-\d\d) (?=\d)/, "$1T"); const m = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d)?)(?:\.\d+)?)?$/.exec(iso);
    ms = Date.parse(m ? `${m[1]}T${m[2] || "23:59:59"}-03:00` : /^\d{4}-\d\d-\d\dT/.test(iso) ? iso : NaN);
  }
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}
const situation = (v) => (v === true || /^(1|true|active|enabled|ativo|ativa)$/i.test(String(v)) ? "ACTIVE" : v === false || /^(0|false|inactive|disabled|blocked|banned|inativo|inativa|bloqueado|bloqueada)$/i.test(String(v)) ? "INACTIVE" : String(v).toUpperCase());
const clean = (x) => (!x || typeof x !== "object" ? x : { ...x, ...("is_trial" in x ? { is_trial: yes(x.is_trial) ? "YES" : "NO" } : {}), ...("is_adult" in x ? { is_adult: yes(x.is_adult) } : {}),
  ...(x.status !== undefined && x.status !== null ? { status: situation(x.status) } : {}), ...("expires_at" in x ? { expires_at: dateOf(x.expires_at) } : {}) });

/* ---------- pedido ---------- */
const CHANGES = new Set(["renovar", "criar", "editar", "trocar_pacote", "trocar_telas", "situacao", "cortesia", "sincronizar", "apagar"]);
export const ACTIONS = ["conta", "dns", "pacotes", "clientes", "cliente", "cliente_por_usuario", ...CHANGES];
const REFUSED = [400, 401, 402, 403, 404, 422, 429]; // HTTP que, mesmo sem código, quer dizer "não executei". O resto (409, 425, 3xx…) é dúvida
/** O que dizer quando a API manda só o código. */
const SAY = {
  saldo_insuficiente: "créditos insuficientes", nao_encontrado: "o cliente não existe no painel", duplicado: "já existe um cliente com esse usuário, ou há mais de um igual", dados_invalidos: "o painel não aceitou os dados",
  acao_desconhecida: "a API ainda não faz essa ação", painel_desconhecido: "o DeltaTV ainda não atende este tipo de painel. Avise o suporte", em_andamento: "o pedido ainda está em andamento",
};
/** A API entra no painel antes de responder: mais tempo para quem muda algo. É o prazo total, não só o silêncio. */
const limitMs = (acao) => (Number(process.env.PANEL_API_TIMEOUT_SECONDS) || (CHANGES.has(acao) ? 45 : 30)) * 1000;
async function ask(acao, call) {
  const ms = limitMs(acao); const signal = AbortSignal.timeout(ms);
  try { return await request({ ...call, label: acao, maxBody: 12 * 1024 * 1024, timeoutMs: ms, signal }, 0); }
  catch (e) {
    if (signal.aborted || e?.code === "TRIAL_TIMEOUT") throw new AppError(504, "PANEL_TIMEOUT", "A API do painel demorou demais para responder.");
    throw e instanceof AppError ? e : new AppError(502, "RENEW_PANEL_ANSWER", "A conexão com a API do painel caiu no meio da resposta.");
  }
}
/** Uma ação. Devolve { ok, status, json, error, said }. Só o 429 (pedido nem começou) é repetido, com o mesmo id_pedido. */
async function send(server, cfg, acao, call) {
  const hide = [Buffer.from(JSON.stringify(panelOf(cfg))).toString("base64"), cfg.secret, encodeURIComponent(cfg.secret), server.token, new URL(server.url).host].filter(Boolean);
  for (let turn = 0; ; turn += 1) {
    const res = await ask(acao, call);
    let j = null; try { j = JSON.parse(res.text); } catch { /* página */ }
    const json = !!j && typeof j === "object" && !Array.isArray(j);
    const code = json ? String(j.erro || j.error || "") : ""; const known = Object.hasOwn(ERRORS, code);
    const good = res.status >= 200 && res.status < 300 && json && j.ok === true && !code; // sem "ok": true não é sucesso: pode ser um aviso de sessão vencida com HTTP 200
    let [status, error] = good ? [res.status, ""] : known ? ERRORS[code] : [res.status, ""];
    if (!good && !known && json && !REFUSED.includes(status)) status = 500; // não disse por quê, ou pode ter executado
    const wait = Number(res.headers?.["retry-after"]);
    if (status === 429 && turn < 2 && !(wait > 20)) { await sleep(test() ? 5 : (wait > 0 ? wait : 3) * 1000 + Math.random() * 400); continue; }
    if (!good && !json && ![401, 429].includes(status)) throw ours(`A API do painel não respondeu como deveria (HTTP ${res.status}).`, `“${acao}”: a resposta não é JSON (HTTP ${res.status}). Confira PANEL_API_URL e se a API libera o IP desta VPS, sem captcha nem desafio da Cloudflare.`);
    if (status === 404 && code !== "nao_encontrado") throw ours("A API do painel não reconheceu o pedido (HTTP 404).", `“${acao}”: HTTP 404 sem o erro nao_encontrado. Confira PANEL_API_URL.`);
    if (error === "token") note("a API recusou o PANEL_API_TOKEN."); else if (error === "ip_not_allowed") note("a API não aceita o IP desta VPS.");
    const text = json ? [Object.values(j.errors && typeof j.errors === "object" ? j.errors : {}).flat()[0], j.mensagem, j.message, j.msg, known || code === "em_andamento" ? SAY[code] : code].find((v) => typeof v === "string" && v) || (j.ok === undefined ? "a resposta veio sem “ok”" : "") : "";
    return { ok: good, status, json: j, error, said: good ? "" : mask(text, hide).slice(0, 200) };
  }
}
const no = (r) => ({ ok: false, status: r.status, data: null, meta: null, error: r.error, said: r.said, own: true });
const yesOf = (data, meta = null, status = 200) => ({ ok: true, status, data, meta, error: "", said: "", own: true });
const isRow = (x) => !!x && typeof x === "object" && !Array.isArray(x);

/* ---------- resposta ---------- */
function listOf(acao, r, query) {
  const data = r.json.data ?? r.json.dados; const meta = r.json.meta || null;
  if (!Array.isArray(data) || !data.every(isRow)) throw wrong(`A API do painel não devolveu uma lista em “${acao}”.`);
  // Linha sem identificação sumiria da tela sem ninguém saber.
  const miss = acao === "clientes" ? ["id", "username"] : acao === "pacotes" ? ["id"] : [];
  for (const k of miss) if (data.some((x) => x[k] === undefined || x[k] === null || x[k] === "")) throw wrong(`A API do painel mandou uma linha sem “${k}” em “${acao}”.`);
  if (meta?.current_page != null && query.page && Number(meta.current_page) !== Number(query.page)) throw wrong(`A API do painel devolveu a página ${meta.current_page} de “${acao}”, e não a ${query.page}.`);
  // Página cheia sem dizer quantas são: seguir em frente esconderia clientes.
  if (!(Number(meta?.last_page) > 0) && data.length === Number(query.per_page) && data.length > 1) throw wrong(`A API do painel não informou meta.last_page em “${acao}”, então a lista viria cortada.`);
  return yesOf(data.map(clean), meta, r.status);
}
/** Consulta de um cliente: tem de ser exatamente o que foi pedido. */
function clientOf(r, field, value) {
  const data = clean(r.json.data ?? r.json.dados);
  if (!isRow(data) || String(data[field]) !== String(value)) throw wrong("A API do painel devolveu um cliente diferente do que foi pedido. Nada foi mudado.");
  for (const k of ["id", "username"]) if (data[k] === undefined || data[k] === null || data[k] === "") throw wrong(`A API do painel devolveu o cliente sem “${k}”. Nada foi mudado.`);
  return data;
}

/* ---------- acesso recusado ---------- */
// Senha errada não é tentada de novo por 5 minutos com os mesmos dados: renovações automáticas travariam a conta da revenda no painel.
const COOL = 300_000; const refused = new Map();
const keyOf = (cfg) => createHash("sha256").update(JSON.stringify(panelOf(cfg))).digest("hex");
export const panelApiForget = (cfg) => refused.delete(keyOf(cfg));

/** `key`: o mesmo pagamento manda sempre o mesmo id_pedido, para a API não executar duas vezes se a revenda tentar de novo. */
export async function panelApi(cfg, method, path, { query = {}, body = null, key = "" } = {}) {
  const server = apiServer(); if (!server.ready) throw new AppError(503, "PANEL_API_OFF", "A ligação com este painel está desligada no DeltaTV no momento. Avise o suporte.");
  const [acao, dados] = actionOf(method, path, { query, body }); const who = keyOf(cfg); const last = refused.get(who);
  if (last && last.at > Date.now() - COOL) return last.answer;
  const id = key ? createHash("sha256").update(key).digest("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5") : randomUUID();
  const r = await send(server, cfg, acao, build(server, cfg, method, path, { query, body }, acao, dados, id));
  if (!r.ok) { const answer = no(r); if (r.status === 401 && r.error !== "token") { /* token é do DeltaTV: não trava conta de ninguém */ if (refused.size > 500) refused.clear(); refused.set(who, { at: Date.now(), answer }); } return answer; }
  refused.delete(who);
  if (LISTS.includes(acao)) return listOf(acao, r, query);
  if (acao === "cliente") return yesOf(clientOf(r, "id", dados.id));
  if (acao === "cliente_por_usuario") { const c = clientOf(r, "username", dados.username); return c.deleted_at ? no({ status: 404, error: "", said: SAY.nao_encontrado }) : yesOf(c); } // na lixeira do painel: não renova
  const data = r.json.data ?? r.json.dados;
  if (acao === "conta") return yesOf({ creditsBalance: data?.credits ?? null, due: dateOf(data?.expires_at), actions: Array.isArray(data?.acoes) ? ACTIONS.filter((a) => data.acoes.includes(a)) : null });
  // Mudança: resposta sem o id, ou de outro cliente, não serve de prova. Vai vazia, e quem chamou relê.
  return yesOf(isRow(data) && (dados.id === undefined || String(data.id) === String(dados.id)) ? clean(data) : {}, null, r.status);
}
