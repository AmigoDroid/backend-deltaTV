export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Soma meses de calendário a um instante em segundos (31/01 + 1 mês = 28/02). */
export function addMonthsSec(sec, months) {
  const d = new Date(sec * 1000); const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + months);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return Math.floor(d.getTime() / 1000);
}

/** Sigma pela API de Revenda. Quem ainda tem o token de integração antigo (com o ID do usuário) segue pelo jeito antigo. */
export const bySigma = (cfg) => (cfg?.type === "sigma" && !cfg.userId) || bySigmaLogin(cfg) || byPanelApi(cfg);
/** Pela API do DeltaTV, com o acesso do painel da revenda em cada pedido (panel-api.js). */
export const byPanelApi = (cfg) => cfg?.type === "painel_api";
/** Endereço do painel da revenda. No "Painel por API" é o do painel, nunca o da API. */
export const siteOf = (cfg) => (byPanelApi(cfg) ? cfg.panelUrl : cfg?.url) || "";
/** Sigma com o usuário e a senha da revenda, entrando pela tela de login num Chromium (panel-sigma-login.js). */
export const bySigmaLogin = (cfg) => cfg?.type === "sigma_login";

/** Tipos em que o DeltaTV entra com o usuário e a senha do painel: Neey Imports e outros painéis com o mesmo sistema. */
/** O painel respondeu que o usuário não existe (ou está na lixeira, com o pacote que tinha). */
export const lineGone = (e) => (e?.code === "RENEW_LINE_NOT_FOUND" ? { gone: true } : e?.code === "RENEW_LINE_IN_TRASH" ? { gone: true, was: e.was || {} } : {});
/** Painel Deadpool: usuário e senha, lido pelas páginas dele (panel-deadpool.js). */
export const byDeadpool = (cfg) => cfg?.type === "deadpool";
export const byLogin = (cfg) => cfg?.type === "neey" || cfg?.type === "login";
