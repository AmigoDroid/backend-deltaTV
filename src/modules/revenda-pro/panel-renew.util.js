export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Soma meses de calendário a um instante em segundos (31/01 + 1 mês = 28/02). */
export function addMonthsSec(sec, months) {
  const d = new Date(sec * 1000); const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + months);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return Math.floor(d.getTime() / 1000);
}

/** Sigma pela API de Revenda. Quem ainda tem o token de integração antigo (com o ID do usuário) segue pelo jeito antigo. */
export const bySigma = (cfg) => cfg?.type === "sigma" && !cfg.userId;

/** Tipos em que o DeltaTV entra com o usuário e a senha do painel: Neey Imports e outros painéis com o mesmo sistema. */
export const byLogin = (cfg) => cfg?.type === "neey" || cfg?.type === "login";
