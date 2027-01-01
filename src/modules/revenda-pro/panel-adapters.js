/*
 * O que cada tipo de painel permite fazer pelo DeltaTV, num formato só. A tela lê `caps` e mostra apenas o que existe.
 *   source "panel": o painel informa a lista de clientes dele;
 *   source "local": o painel não tem lista na API; mostramos os clientes que têm TV ativa nos DNS deste painel.
 */
import crypto from "node:crypto";
import { AppError } from "../../shared/errors.js";
import { deadpoolAccess, deadpoolBlock, deadpoolCheck, deadpoolClients, deadpoolCreate, deadpoolEndSession, deadpoolPackages, deadpoolUpdate } from "./panel-deadpool.js";
import { neeyAccess, neeyDomains, neeyCheck, neeyClients, neeyCreate, neeyDelete, neeyEndSession, neeyPackages, neeyUpdate } from "./panel-neey.js";
import { sigmaAccess, sigmaBlock, sigmaCheck, sigmaClient, sigmaClients, sigmaCourtesy, sigmaCreate, sigmaDelete, sigmaDomains, sigmaPackages, sigmaResync, sigmaUpdate } from "./panel-sigma-named.js";
import { sigmaEndSession } from "./panel-sigma-login.js";
import { panelApiForget } from "./panel-api.js";
import { addMonthsSec, byPanelApi, byDeadpool, byLogin, bySigma, bySigmaLogin, sleep } from "./panel-renew.util.js";
import { xuiAccess, xuiBlock, xuiCheck, xuiClients, xuiCreate, xuiDelete, xuiPackages, xuiUpdate } from "./panel-xui.js";
import { form, mask, panelSays, parseCredentials, request } from "./trial-generator.service.js";

const NONE = { source: "local", create: false, packages: false, screens: false, period: "months", months: [1, 2, 3, 6, 12], edit: [], trash: false, purge: false, block: false, check: false, domains: false, courtesy: false, resync: false };
export const CAPS = {
  neey: { ...NONE, source: "panel", create: true, packages: true, screens: true, edit: ["name", "phone", "packageName", "connections", "until", "priceCents", "notes", "vodPackage"], trash: true, check: true, domains: true },
  get login() { return this.neey; }, // mesmo sistema do Neey, em outro endereço
  deadpool: { ...NONE, source: "panel", create: true, packages: true, screens: true, edit: ["name", "packageName", "connections"], spends: true, block: true, check: true },
  xui: { ...NONE, source: "panel", create: true, packages: true, screens: true, edit: ["notes", "connections", "until"], purge: true, block: true, check: true },
  xtream: { ...NONE, create: true, screens: true, edit: ["connections", "until"] },
  activation: { ...NONE, create: true, packages: true, months: [1, 3, 6, 12], check: true },
  // `spends`: o painel pode descontar crédito nessas mudanças.
  sigma: { ...NONE, source: "panel", create: true, packages: true, screens: true, period: "package", edit: ["name", "phone", "packageName", "connections", "notes"], spends: true, purge: true, check: true, domains: true, courtesy: true, resync: true },
  get painel_api() { return { ...this.sigma, block: true }; },
  // Pela tela do Sigma: só o que o mapa de rotas mostrou. Trocar pacote e telas e dar cortesia continuam no token.
  sigma_login: { ...NONE, source: "panel", create: true, packages: true, screens: true, period: "package", edit: ["name", "phone", "notes"], purge: true, block: true, check: true, domains: true },
  client_api: NONE, chatbot: NONE, custom: NONE,
};
export const capsOf = (cfg) => {
  const c = CAPS[cfg?.type] || NONE;
  if (byPanelApi(cfg) && Array.isArray(cfg.actions)) { // a API disse o que sabe fazer: a tela não mostra botão que não funciona
    const has = (x) => cfg.actions.includes(x);
    return { ...c, create: has("criar"), edit: c.edit.filter((k) => has({ packageName: "trocar_pacote", connections: "trocar_telas" }[k] || "editar")), block: has("situacao"), purge: has("apagar"), courtesy: has("cortesia"), resync: has("sincronizar"), domains: has("dns") };
  }
  // Tipos em que o período só vale com o pacote dele configurado.
  if (cfg?.type === "sigma" && !bySigma(cfg)) return { ...NONE, months: [1, 3, 6, 12].filter((m) => cfg.packages?.[m]) };
  return c;
};
export const need = (ok, what) => { if (!ok) throw new AppError(409, "PANEL_UNSUPPORTED", `Este tipo de painel não permite ${what} pelo DeltaTV.`); };
const now = () => Math.floor(Date.now() / 1000);
const digits = (n) => String(crypto.randomInt(1, 10)) + Array.from({ length: n - 1 }, () => crypto.randomInt(0, 10)).join("");

/* ---------- Xtream UI antigo: cria e edita pelo usuário e senha; não lista nem apaga ---------- */
async function xtream(cfg, sub, body) {
  const u = new URL(cfg.url); u.search = ""; u.hash = "";
  const res = await request({ method: "POST", url: `${u.href.replace(/\/+$/, "")}/api.php?action=user&sub=${sub}`, headers: { "content-type": "application/x-www-form-urlencoded" }, body: form(body) }, 0);
  let j = null; try { j = JSON.parse(res.text); } catch { /* */ }
  if (!j || typeof j !== "object") throw new AppError(502, "RENEW_PANEL_ANSWER", `O Xtream UI não respondeu como API (HTTP ${res.status}). Confira o endereço e se o IP da VPS está liberado na API do painel.`);
  if (j.result !== true) throw new AppError(502, "PANEL_REFUSED", `O Xtream UI recusou: ${({ EXISTS: "esse usuário já existe", "NOT EXISTS": "usuário e senha não existem no painel" })[j.error] || mask(String(j.error || "sem detalhe")).slice(0, 120)}.`);
  return j;
}
const bouquetsOf = (cfg) => String(cfg.bouquets || "").split(/[,\s]+/).map(Number).filter((n) => Number.isInteger(n) && n > 0);

/* ---------- Activation Panel: cria, consulta e renova; não lista, não edita e não apaga ---------- */
async function activation(cfg, params) {
  const u = new URL(cfg.url); u.search = form({ ...params, api_key: cfg.apiKey });
  const res = await request({ method: "GET", url: u.href }, 0);
  let j = null; try { j = JSON.parse(res.text); } catch { /* */ }
  if (!j || typeof j !== "object") throw new AppError(502, "RENEW_PANEL_ANSWER", `O painel não respondeu como API (HTTP ${res.status}). Confira o endereço (termina em api.php) e a API Key.`);
  return { rows: Array.isArray(j) ? j : [j], text: res.text };
}
const said = (cfg, r) => mask(panelSays(r.text) || "sem detalhe", [cfg.apiKey]).slice(0, 160);
const okRow = (x) => /^(true|1|ok|success)$/i.test(String(x?.status ?? ""));

/**
 * Cria o cliente. `verify(username, password)` lê o vencimento no servidor (player_api). Devolve { username, password, until, warning? }.
 * Uma chamada só; na dúvida, pede para conferir em vez de repetir.
 */
export async function createOn(cfg, input, { verify, waits }) {
  if (capsOf(cfg).packages && !input.packageName) throw new AppError(422, "PANEL_BAD_PACKAGE", "Escolha o pacote.");
  if (byLogin(cfg)) return neeyCreate(cfg, { ...input, ...(waits ? { waits } : {}) });
  if (byDeadpool(cfg)) return deadpoolCreate(cfg, { ...input, ...(waits ? { waits } : {}) });
  if (cfg.type === "xui") return xuiCreate(cfg, { ...input, ...(waits ? { waits } : {}) });
  if (bySigma(cfg)) return sigmaCreate(cfg, { ...input, ...(waits ? { waits } : {}) });
  const until = addMonthsSec(now(), input.months);
  if (cfg.type === "xtream") {
    const bouquet = bouquetsOf(cfg);
    if (!bouquet.length) throw new AppError(422, "PANEL_BOUQUETS_REQUIRED", "Informe os IDs dos bouquets em Painéis → Editar painel. Sem eles o cliente seria criado sem canais.");
    const username = digits(12); const password = digits(12); let net = false;
    try {
      await xtream(cfg, "create", { "user_data[username]": username, "user_data[password]": password, "user_data[max_connections]": input.connections, "user_data[exp_date]": until, "user_data[is_trial]": 0,
        "user_data[is_restreamer]": 0, "user_data[bouquet]": JSON.stringify(bouquet) });
    } catch (e) { if (e.code === "PANEL_REFUSED") throw e; net = true; }
    const seen = await settle(() => verify(username, password), waits);
    if (net && !seen) throw new AppError(502, "PANEL_CREATE_UNCONFIRMED", `O painel não confirmou o cadastro. Antes de tentar de novo, procure o usuário ${username} no painel, para não criar duas vezes.`);
    return { username, password, until: seen || until };
  }
  need(cfg.type === "activation", "criar clientes");
  if (![1, 3, 6, 12].includes(input.months)) throw new AppError(422, "PANEL_BAD_PERIOD", "Este painel aceita 1, 3, 6 ou 12 meses.");
  let r;
  try { r = await activation(cfg, { action: "new", type: "m3u", sub: input.months, pack: input.packageName, note: [input.name, input.phone].filter(Boolean).join(" - ") }); }
  catch (e) { throw new AppError(502, "PANEL_CREATE_UNCONFIRMED", `${e instanceof AppError ? e.message : "O painel não respondeu."} Confira no painel se o cliente foi criado antes de tentar de novo.`); }
  const x = r.rows[0]; const made = parseCredentials(JSON.stringify(x));
  if (!okRow(x)) throw new AppError(502, "PANEL_REFUSED", `O painel recusou o cadastro. Ele disse: “${said(cfg, r)}”`);
  if (!made?.username || !made.password) throw new AppError(502, "PANEL_CREATE_UNCONFIRMED", "O painel criou o cliente, mas não informou o usuário e a senha. Veja no painel; não crie de novo.");
  return { ...made, until: (await settle(() => verify(made.username, made.password), waits)) || until };
}
async function settle(read, waits = [0, 2_000]) {
  for (const w of waits) { if (w) await sleep(w); const v = await read().catch(() => null); if (v) return v; }
  return null;
}

export async function packagesOf(cfg) {
  if (byLogin(cfg)) { const o = await neeyPackages(cfg); return { period: "months", ...o, packages: o.packages.map((name) => ({ id: name, name })) }; }
  if (byDeadpool(cfg)) return deadpoolPackages(cfg);
  if (cfg.type === "xui") return xuiPackages(cfg);
  if (bySigma(cfg)) return sigmaPackages(cfg);
  if (cfg.type === "activation") {
    const { rows } = await activation(cfg, { action: "bouquet" });
    return { period: "months", packages: [{ id: "all", name: "Todos os pacotes" }, ...rows.filter((x) => x?.id && x?.name).map((x) => ({ id: String(x.id), name: String(x.name) }))] };
  }
  return { period: "months", packages: [] };
}

/** Lista do próprio painel: { clients, trash, caps }. */
export async function clientsOf(cfg) {
  if (byLogin(cfg)) return { ...(await neeyClients(cfg)), caps: capsOf(cfg) };
  if (byDeadpool(cfg)) return { ...(await deadpoolClients(cfg)), caps: capsOf(cfg) };
  if (bySigma(cfg)) return { ...(await sigmaClients(cfg)), caps: capsOf(cfg) };
  const { reseller, clients, account } = await xuiClients(cfg);
  // Conta de revenda do XUI: telas e vencimento vêm do pacote.
  return { clients, account, trash: null, caps: reseller ? { ...capsOf(cfg), screens: false, period: "package", edit: ["notes"] } : capsOf(cfg) };
}

/** Um cliente do painel pelo id, com a senha (uso interno do servidor). */
export async function clientOn(cfg, id) {
  if (bySigma(cfg)) return sigmaClient(cfg, id); // o Sigma busca um só: não precisa ler a lista inteira
  return (await clientsOf(cfg)).clients.find((x) => x.id === id) || null;
}

/** `account`: { password } do cliente, nos painéis sem lista. */
export async function updateOn(cfg, { id, username, patch, account, verify, waits }) {
  const caps = capsOf(cfg);
  for (const k of Object.keys(patch)) need(caps.edit.includes(k), "mudar esse campo");
  const more = waits ? { waits } : {};
  if (byLogin(cfg)) return neeyUpdate(cfg, { id, username, patch, ...more });
  if (byDeadpool(cfg)) return deadpoolUpdate(cfg, { id, username, patch, ...more });
  if (cfg.type === "xui") return xuiUpdate(cfg, { id, username, patch, ...more });
  if (bySigma(cfg)) return sigmaUpdate(cfg, { id, username, patch, ...more });
  const sec = patch.until ? Math.floor(Date.parse(`${patch.until}T23:59:59-03:00`) / 1000) : null;
  await xtream(cfg, "edit", { username, password: account.password, ...(sec ? { "user_data[exp_date]": sec } : {}), ...(patch.connections !== undefined ? { "user_data[max_connections]": patch.connections } : {}) });
  const seen = await settle(async () => { const v = await verify(username, account.password); return !sec || Math.abs((v || 0) - sec) < 86_400 ? v : null; }, waits);
  if (sec && !seen) throw new AppError(502, "PANEL_UPDATE_UNCONFIRMED", "O painel aceitou, mas o vencimento no servidor não mudou. Confira antes de tentar de novo.");
  return { until: seen };
}
export async function removeFrom(cfg, { id, username, purge }) {
  const caps = capsOf(cfg);
  if (byLogin(cfg)) return neeyDelete(cfg, { id, username, purge });
  need(purge ? caps.purge : caps.trash, purge ? "apagar clientes" : "mover para a lixeira");
  return bySigma(cfg) ? sigmaDelete(cfg, { id, username }) : xuiDelete(cfg, { id, username });
}
export async function courtesyOn(cfg, { waits, ...ref }) { need(capsOf(cfg).courtesy, "dar dias de cortesia"); return sigmaCourtesy(cfg, { ...ref, ...(waits ? { waits } : {}) }); }
export async function resyncOn(cfg, ref) { need(capsOf(cfg).resync, "sincronizar o cliente"); return sigmaResync(cfg, ref); }
export async function blockOn(cfg, ref) { need(capsOf(cfg).block, "bloquear clientes"); if (byDeadpool(cfg)) return deadpoolBlock(cfg, ref); return bySigma(cfg) ? sigmaBlock(cfg, ref) : xuiBlock(cfg, ref); }
export async function accessOn(cfg, { id, username }) {
  if (byDeadpool(cfg)) return deadpoolAccess(cfg, { id, username });
  if (cfg.type === "xui") return xuiAccess(cfg, { id, username });
  if (bySigma(cfg)) return sigmaAccess(cfg, { id, username });
  return neeyAccess(cfg, { id, username });
}
/** DNS que o painel informa. */
export async function domainsOf(cfg) { need(capsOf(cfg).domains, "buscar os DNS"); return bySigma(cfg) ? sigmaDomains(cfg) : neeyDomains(cfg); }
/** Encerra a sessão guardada do painel, nos tipos por usuário e senha. */
export const endSession = async (cfg) => { if (byLogin(cfg)) await neeyEndSession(cfg).catch(() => {}); if (byDeadpool(cfg)) await deadpoolEndSession(cfg); if (bySigmaLogin(cfg)) await sigmaEndSession(cfg).catch(() => {}); if (byPanelApi(cfg)) panelApiForget(cfg); };
/** Confere o acesso sem mudar nada. */
export async function checkOn(cfg) {
  if (byLogin(cfg)) return neeyCheck(cfg);
  if (byDeadpool(cfg)) return deadpoolCheck(cfg);
  if (cfg.type === "xui") return xuiCheck(cfg);
  if (bySigma(cfg)) return sigmaCheck(cfg);
  need(cfg.type === "activation", "conferir o acesso; teste com um cliente seu");
  let r = await activation(cfg, { action: "reseller" });
  if (!okRow(r.rows[0]) && r.rows[0]?.credits === undefined) r = await activation(cfg, { action: "reseller_info" });
  const x = r.rows[0];
  if (!okRow(x) && x?.credits === undefined) throw new AppError(422, "RENEW_LOGIN", `O painel não aceitou a API Key. Ele disse: “${said(cfg, r)}”`);
  return { ok: true, clients: null, credits: Number(x.credits) || 0 };
}
