/**
 * App white-label ligado a um CÓDIGO do parceiro: o pool de DNS, o monitoramento e o failover são os do código.
 * Não existe monitor, ranking ou agendador novo aqui: a saúde vem de provider_health (provider-monitor) e a
 * escolha usa o mesmo núcleo do legado (resolveForWhiteLabel em provider-monitor/resolve.service.js).
 *
 * Feature flag: WL_CODE_DNS_ENABLED=true liga o caminho novo. Desligada, todo app usa white_label_app_servers (como antes).
 * Credenciais IPTV do cliente: só em memória, apenas para confirmar a conta no DNS candidato. Nunca gravadas nem logadas.
 */
import { Op } from "sequelize";
import { PartnerCode, WhiteLabelApp } from "../../db/models/index.js";
import { AppError } from "../../shared/errors.js";
import { probeAccount } from "../xtream/xtream.service.js";
import { serversForCode, rankedServersForCode } from "../provider-monitor/code-pool.service.js";
import { resolveForWhiteLabel, whiteLabelRouteOf, rememberWhiteLabelRoute } from "../provider-monitor/resolve.service.js";

export const wlCodeDnsEnabled = () => process.env.WL_CODE_DNS_ENABLED === "true";
const MAX_ATTEMPTS = 6;

/** Origem Xtream (esquema://host:porta) do DNS cadastrado pelo parceiro: o mesmo alvo que o resolvedor autentica. */
export function providerOrigin(provider) {
  try { return new URL(String(provider.baseUrl).trim()).origin; } catch { return null; }
}
const publicServer = (s) => ({ name: s.name, baseUrl: providerOrigin(s), providerId: s.id });

/** Código utilizável pelo app: existe, ativo, não expirado, não apagado e do MESMO parceiro do app. */
export async function usableCodeFor(app, { transaction } = {}) {
  if (!app?.partnerCodeId || !app.partnerId) return null;
  const code = await PartnerCode.findOne({ where: { id: app.partnerCodeId, partnerId: app.partnerId, deletedAt: null },
    attributes: ["id", "partnerId", "providerId", "status", "expiresAt", "label", "code"], transaction });
  if (!code || code.status !== "active" || (code.expiresAt && new Date(code.expiresAt) <= new Date())) return null;
  return code;
}

/** Qual fonte de DNS o app usa agora: "code" (pool do código) ou "servers" (lista própria, comportamento antigo). */
export async function dnsSourceFor(app) {
  if (!wlCodeDnsEnabled() || !app.partnerCodeId) return { mode: "servers", code: null };
  const code = await usableCodeFor(app);
  return code ? { mode: "code", code } : { mode: "servers", code: null, codeUnavailable: true };
}

/**
 * Escolhe o DNS do pool do código para a conta deste cliente.
 *  - login=true: a conta PRECISA ser confirmada (probeAccount) antes de responder; devolve também os dados da conta.
 *  - avoidProviderId: DNS que o app relatou com falha (vale só nesta chamada, não é gravado).
 * Ordem: núcleo legado (override > emergência > automático por saúde/latência com verificação da conta) e, se ele não
 * achar candidato (monitor desligado, sem medição recente), tentativa em ordem do ranking do código, confirmando a conta.
 */
export async function pickCodeRoute({ code, wlActivationId = null, credentials, login = false, avoidProviderId = null }) {
  const originalProviderId = await whiteLabelRouteOf(wlActivationId);
  const pool = await serversForCode(code, { bypassCache: true, emergency: true });
  let chosen = null, account = null;
  const resolved = await resolveForWhiteLabel({ code, wlActivationId, originalProviderId, avoidProviderId }, credentials);
  if (resolved.provider && resolved.provider.id !== avoidProviderId) {
    if (!login) chosen = resolved.provider;
    else {
      const probe = await probeAccount({ baseUrl: providerOrigin(resolved.provider), ...credentials });
      if (probe.ok) { chosen = resolved.provider; account = probe.account; }
    }
  }
  let invalid = 0, tried = 0;
  if (!chosen) {
    const ranked = (await rankedServersForCode(code)).filter(s => s.status === "active" && s.id !== avoidProviderId);
    // Reserva fora do ranking (ex.: emergência com DNS extra) entra no fim, sem passar do limite de tentativas.
    for (const s of pool) if (s.status === "active" && s.id !== avoidProviderId && !ranked.some(r => r.id === s.id)) ranked.push(s);
    for (const server of ranked.slice(0, MAX_ATTEMPTS)) {
      const origin = providerOrigin(server);
      if (!origin) continue;
      tried++;
      const probe = await probeAccount({ baseUrl: origin, ...credentials });
      if (probe.ok) { chosen = server; account = probe.account; break; }
      if (probe.reason === "invalid") invalid++;
    }
  }
  if (!chosen) {
    if (!pool.length) throw new AppError(503, "NO_SERVERS", "O responsável ainda não configurou servidores para o aplicativo.");
    if (tried > 0 && invalid === tried) throw new AppError(403, "XTREAM_INVALID", "Usuário ou senha inválidos no servidor cadastrado.");
    throw new AppError(503, "XTREAM_UNAVAILABLE", "Nenhum servidor confirmou a conta neste momento.");
  }
  if (wlActivationId) await rememberWhiteLabelRoute(wlActivationId, chosen.id).catch(e => console.warn("[wl-dns] rota", e.message));
  const servers = [chosen, ...pool.filter(s => s.id !== chosen.id && s.status === "active")].map(publicServer);
  return { provider: chosen, providerId: chosen.id, baseUrl: providerOrigin(chosen), servers, account,
    changed: Boolean(originalProviderId) && originalProviderId !== chosen.id };
}

/** Rota atual gravada para a instalação, desde que ainda pertença ao pool do código (sem credenciais). */
export async function currentCodeRoute(code, wlActivationId) {
  const providerId = await whiteLabelRouteOf(wlActivationId);
  if (!providerId) return { providerId: null, baseUrl: null };
  const pool = await serversForCode(code, { emergency: true });
  const server = pool.find(s => s.id === providerId);
  return server ? { providerId: server.id, baseUrl: providerOrigin(server) } : { providerId: null, baseUrl: null };
}

/** Opções do seletor "Código do app" no painel do parceiro: só códigos ativos DELE, com pool e saúde. */
export async function codeOptionsFor(partnerId) {
  const codes = await PartnerCode.findAll({ where: { partnerId, status: "active", deletedAt: null,
    [Op.or]: [{ expiresAt: null }, { expiresAt: { [Op.gt]: new Date() } }] },
    attributes: ["id", "partnerId", "providerId", "status", "expiresAt", "label", "code"],
    order: [["createdAt", "DESC"]], limit: 200 });
  const usage = await WhiteLabelApp.count({ where: { partnerId, partnerCodeId: { [Op.in]: codes.map(c => c.id) } }, group: ["partnerCodeId"] })
    .catch(() => []);
  const usedBy = new Map((Array.isArray(usage) ? usage : []).map(r => [r.partnerCodeId, Number(r.count)]));
  const out = [];
  for (const code of codes) {
    const ranked = await rankedServersForCode(code);
    const states = ranked.map(s => s.health?.state ?? "unknown");
    const best = ranked[0];
    out.push({ id: code.id, code: code.code, label: code.label, expiresAt: code.expiresAt,
      servers: ranked.length, healthy: states.filter(s => s === "healthy").length, slow: states.filter(s => s === "slow").length,
      down: states.filter(s => s === "down").length, appsUsing: usedBy.get(code.id) ?? 0,
      best: best ? { name: best.name, state: best.health?.state ?? "unknown", latencyMs: best.health?.latencyMs ?? null } : null });
  }
  return out;
}

/** Resumo do código vinculado para exibição (painel do parceiro e do superadmin, somente leitura no superadmin). */
export async function linkedCodeSummary(app) {
  if (!app.partnerCodeId) return null;
  const code = await PartnerCode.findOne({ where: { id: app.partnerCodeId }, attributes: ["id", "partnerId", "providerId", "status", "expiresAt", "label", "code", "deletedAt"] });
  if (!code) return null;
  const usable = code.partnerId === app.partnerId && code.status === "active" && !code.deletedAt && !(code.expiresAt && new Date(code.expiresAt) <= new Date());
  let best = null, servers = 0;
  if (usable) {
    const ranked = await rankedServersForCode(code);
    servers = ranked.length;
    if (ranked[0]) best = { name: ranked[0].name, state: ranked[0].health?.state ?? "unknown", latencyMs: ranked[0].health?.latencyMs ?? null };
  }
  return { id: code.id, code: code.code, label: code.label, usable, servers, best, enabled: wlCodeDnsEnabled() };
}
