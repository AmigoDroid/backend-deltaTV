/*
 * As funções do panel-sigma.js para quem as usa em mais de um tipo de painel. No "Painel por API" o painel pode não ser um Sigma: as mensagens
 * dizem "painel" no lugar do nome. Nos tipos do Sigma nada muda.
 */
import { AppError } from "../../shared/errors.js";
import * as sigma from "./panel-sigma.js";
import { byPanelApi } from "./panel-renew.util.js";

export const unnamed = (text) => (typeof text === "string" ? text.replace(/painel Sigma\b/g, "painel").replace(/\bSigma\b/g, "painel") : text);
const named = (fn) => async (cfg, ...args) => {
  if (!byPanelApi(cfg)) return fn(cfg, ...args);
  try { const r = await fn(cfg, ...args); if (r && typeof r === "object") for (const k of ["reason", "warning"]) if (r[k]) r[k] = unnamed(r[k]); return r; }
  catch (e) { if (e instanceof AppError) e.message = unnamed(e.message); throw e; }
};
export const sigmaForget = sigma.sigmaForget;
export const [sigmaAccess, sigmaBlock, sigmaCheck, sigmaClient, sigmaClients, sigmaCourtesy, sigmaCreate, sigmaDelete, sigmaDomains, sigmaLookup, sigmaPackages, sigmaRenew, sigmaResync, sigmaTrial, sigmaUpdate] = [
  "sigmaAccess", "sigmaBlock", "sigmaCheck", "sigmaClient", "sigmaClients", "sigmaCourtesy", "sigmaCreate", "sigmaDelete", "sigmaDomains", "sigmaLookup", "sigmaPackages", "sigmaRenew", "sigmaResync", "sigmaTrial", "sigmaUpdate"].map((k) => named(sigma[k]));
