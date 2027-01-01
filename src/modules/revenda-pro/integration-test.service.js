/*
 * Teste de integração de um painel IPTV: uma etapa por chamada, para a tela mostrar o andamento e nenhuma passar do tempo.
 * As etapas de leitura não mudam nada. "create" (cliente de teste) e "renew" (gasta crédito) só rodam com confirmação na tela.
 */
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { assertPublicUrl } from "../../shared/ssrf.js";
import { featureOn } from "../features/features.service.js";
import { panelById } from "./iptv-panel.service.js";
import { capsOf, checkOn, clientsOf, domainsOf, endSession, packagesOf } from "./panel-adapters.js";
import { renewPanelClient } from "./panel-client.service.js";
import { previewRenewal } from "./panel-renew.service.js";
import { mergeRenewConfig, RENEW_TYPES } from "./panel-renew.types.js";
import { apiServer } from "./panel-api-server.js";
import { byPanelApi, bySigma, siteOf } from "./panel-renew.util.js";
import { sigmaForget, sigmaTrial } from "./panel-sigma-named.js";
import { scrub, traced } from "./panel-trace.js";

export const STEPS = ["login", "clients", "packages", "domains", "plan", "create", "renew"];
const n = (v, one, many) => `${v} ${v === 1 ? one : many}`;
const br = (v) => (typeof v === "number" ? new Date(v * 1000).toLocaleDateString("pt-BR", { timeZone: "America/Fortaleza" }) : String(v).slice(0, 10).split("-").reverse().join("/"));
const say = (ok, summary, extra = {}) => ({ status: ok ? "ok" : "warn", summary, ...extra });

const RUN = {
  async login({ cfg }) {
    await endSession(cfg); if (bySigma(cfg)) sigmaForget(cfg);
    const r = await checkOn(cfg);
    return say(true, ["Entrou no painel", r.clients != null && n(r.clients, "cliente", "clientes"), r.credits != null ? n(r.credits, "crédito", "créditos") : "o painel não informou os créditos", r.dueDate && "informou o vencimento da conta"].filter(Boolean).join(" · "));
  },
  async clients({ cfg }) {
    const { clients } = await clientsOf(cfg); if (!clients.length) return say(false, "A lista veio vazia. Se você tem clientes neste painel, algo não bateu.");
    const count = (f) => clients.filter((c) => !f(c)).length; const noUser = count((c) => c.username); const noDate = count((c) => c.until); const noPack = count((c) => c.package);
    const gaps = [noUser && n(noUser, "sem usuário", "sem usuário"), noDate && n(noDate, "sem vencimento", "sem vencimento"), noPack && n(noPack, "sem pacote", "sem pacote")].filter(Boolean);
    const pick = clients.find((c) => c.username && c.until && !c.trial) || clients.find((c) => c.username);
    return say(!noUser && noDate < clients.length, [`Leu ${n(clients.length, "cliente", "clientes")}`, `${clients.filter((c) => c.trial).length} em teste`, ...gaps].join(" · "), { sample: pick?.username || "" });
  },
  async packages({ cfg }) {
    const { packages } = await packagesOf(cfg); if (!packages.length) return say(false, "Nenhum pacote que dê para renovar ou criar.");
    const months = [...new Set(packages.map((p) => p.months).filter(Boolean))].sort((a, b) => a - b);
    return say(true, [n(packages.length, "pacote", "pacotes"), months.length && `períodos: ${months.join(", ")} mês(es)`].filter(Boolean).join(" · "));
  },
  async domains({ cfg }) { const d = await domainsOf(cfg); return d.length ? say(true, `O painel informou ${n(d.length, "DNS", "DNS")}`) : say(false, "O painel não informou nenhum DNS. Cadastre à mão."); },
  /** Acha um cliente e escolhe o pacote da renovação, sem renovar. */
  async plan({ partnerId, panelId, username, months }) {
    if (!username) return say(false, "Sem cliente na lista para simular.");
    const p = await previewRenewal(partnerId, panelId, { username, months });
    return say(!!p.currentUntil, p.currentUntil ? "Achou o cliente, leu o vencimento e escolheu o pacote. Nada foi renovado." : "Achou o cliente, mas o painel não informou o vencimento dele.");
  },
  async create({ cfg, partnerId, panelId, actor }) {
    if (!bySigma(cfg)) throw new AppError(409, "PANEL_UNSUPPORTED", "Este tipo de painel ainda não tem teste de criação por aqui.");
    const r = await sigmaTrial(cfg);
    await audit({ actor, action: "iptv_panel.integration_create", entityType: "iptv_panel", entityId: panelId, metadata: { partnerId, removed: r.removed } });
    return say(r.sameAccess, [`Criou um cliente de teste (${r.username})`, r.sameAccess ? "o painel aceitou o usuário e a senha do DeltaTV" : "o painel trocou o usuário ou a senha que o DeltaTV mandou", r.removed ? "e já apagou" : "ele vence sozinho"].join(" · "));
  },
  async renew({ partnerId, panelId, username, months, actor }) {
    if (!username) throw new AppError(422, "USERNAME_REQUIRED", "Digite o usuário do cliente.");
    const r = await renewPanelClient(partnerId, panelId, { username, months, syncCard: false }, actor); const until = r.until || r.panelUntil;
    return say(true, `Renovou de verdade${until ? ` · agora vence em ${br(until)}` : ""}`);
  },
};

/** `config`: acesso digitado e ainda não salvo (só dá para testar a entrada). Erro do painel não é erro da rota: vira o resultado da etapa. */
export async function runIntegrationStep(partnerId, { panelId, config, step, username = "", months = 1 }, actor) {
  let cfg;
  if (config) {
    if (step !== "login") throw new AppError(422, "PANEL_NOT_SAVED", "Salve o painel para testar o resto.");
    const { feature } = RENEW_TYPES[config.type] || {};
    if (feature && !(await featureOn(feature, partnerId))) throw new AppError(403, "FEATURE_NOT_AVAILABLE", "Este jeito de ligar o painel ainda não está liberado para a sua conta.");
    const out = mergeRenewConfig(config, panelId ? (await panelById(partnerId, panelId)).cfg : null);
    if (out.error) throw new AppError(422, "RENEW_CONFIG_INVALID", out.error);
    cfg = out.cfg; await assertPublicUrl(siteOf(cfg).replace(/\{[a-z]+\}/g, "x"));
  } else cfg = (await panelById(partnerId, panelId)).cfg;
  const caps = capsOf(cfg);
  if (!caps.check || (["clients", "plan"].includes(step) && caps.source !== "panel") || (step === "packages" && !caps.packages) || (step === "domains" && !caps.domains)) throw new AppError(409, "PANEL_UNSUPPORTED", "Este tipo de painel não tem essa etapa.");
  let host = ""; try { host = new URL(siteOf(cfg)).host; } catch { /* endereço com variáveis */ }
  const api = byPanelApi(cfg) ? apiServer() : null; // da API não sai nem o endereço
  const hide = [host, ...(api ? [new URL(cfg.panelUrl).pathname.slice(1), api.token, api.url && new URL(api.url.replace("{rota}", "x")).host] : []), cfg.apiKey, cfg.secret, cfg.userId, username].filter((x) => x && String(x).length >= 3).map(String);
  const at = Date.now();
  const { result, error, calls } = await traced(cfg, hide, () => RUN[step]({ cfg, partnerId, panelId, username, months, actor }));
  if (error && !(error instanceof AppError)) throw error;
  const base = error ? { status: ["RENEW_NO_PACKAGE", "PANEL_UNSUPPORTED"].includes(error.code) ? "warn" : "fail", summary: scrub(error.message, hide), code: error.code } : result;
  return { step, ms: Date.now() - at, ...base, calls };
}
