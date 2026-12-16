import { createHash, timingSafeEqual } from "node:crypto";
import { signJwt, verifyJwt } from "../../shared/crypto.js";
import { Op } from "sequelize";
import {
  sequelize, Partner, WhiteLabelApp, WhiteLabelAppServer,
  WhiteLabelAppActivation, WhiteLabelAppPayment, PartnerCode,
} from "../../db/models/index.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { paged, pageOf } from "../../shared/pagination.js";
import { assertPublicUrl } from "../../shared/ssrf.js";
import { probeAccount, xtreamOrigin } from "../xtream/xtream.service.js";

import { utcDay, extendMonthlyAccess, effectiveAppState, SLOT_STATUSES } from "./white-label.rules.js";
import { assertPlanAllowsApp, assertPlanStillIncludesApps, isSuperadmin } from "./app-plan.js";
import { broadcastChange } from "../../realtime/socket.js";
import { dnsSourceFor, pickCodeRoute, currentCodeRoute, linkedCodeSummary, codeOptionsFor, wlCodeDnsEnabled } from "./white-label-dns.service.js";
import { invalidateServerPools, serversForCode } from "../provider-monitor/code-pool.service.js";
import { rememberWhiteLabelRoute } from "../provider-monitor/resolve.service.js";
const WHITE_LABEL_SESSION_TTL = 20 * 60; // autorização curta; o player precisa renovar durante o uso
const WHITE_LABEL_RECHECK_SECONDS = 5 * 60;
const WHITE_LABEL_REAUTH_SECONDS = 24 * 60 * 60; // rever a conta Xtream ao menos uma vez por dia
function sessionTokenFor(app, activation, authAt = Math.floor(Date.now() / 1000)) {
  return signJwt({ typ: "white_label_app", appId: app.id, activationId: activation.id, authAt }, WHITE_LABEL_SESSION_TTL);
}

const appSummary = (app, count = 0, partnerStatus = "active") => ({
  id: app.id, partnerId: app.partnerId, appKey: app.appKey, name: app.name,
  logoUrl: app.logoUrl, downloadUrl: app.downloadUrl,
  status: app.status, appearanceEnabled: !!app.appearanceEnabled, effectiveStatus: effectiveAppState(app, partnerStatus),
  planOverride: !!app.planOverride, billingExempt: !!app.billingExempt, platform: app.platform ?? null,
  partnerCodeId: app.partnerCodeId ?? null,
  firstSeenAt: app.firstSeenAt ?? null, lastSeenAt: app.lastSeenAt ?? null, firstSeenIp: app.firstSeenIp ?? null, authorizedAt: app.authorizedAt ?? null,
  planType: app.planType, activationLimit: app.activationLimit,
  activeActivations: count, availableActivations: app.planType === "unlimited" ? null : Math.max(0, app.activationLimit - count),
  monthlyFeeCents: app.monthlyFeeCents, paidThrough: app.paidThrough,
  createdAt: app.createdAt, updatedAt: app.updatedAt,
});

async function countActive(appId, transaction) {
  return WhiteLabelAppActivation.count({ where: { appId, status: "active" }, transaction });
}
async function getOwned(id, partnerId, { transaction, lock } = {}) {
  const where = { id, ...(partnerId ? { partnerId } : {}) };
  const app = await WhiteLabelApp.findOne({ where, transaction, ...(lock ? { lock: transaction.LOCK.UPDATE } : {}) });
  if (!app) throw notFound("Aplicativo");
  return app;
}
async function checkedApp(id, partnerId, options = {}) {
  const app = await getOwned(id, partnerId, options);
  if (!app.partnerId) return { app, partner: null }; // app pendente: ainda sem parceiro
  const partner = await Partner.findByPk(app.partnerId, { transaction: options.transaction });
  if (!partner) throw notFound("Contratante");
  return { app, partner };
}
export async function createApp(input, actor) {
  const partner = await Partner.findByPk(input.partnerId);
  if (!partner || partner.status === "deleted") throw notFound("Parceiro ou revenda");
  const { overridePlan = false, ...fields } = input;
  if (overridePlan && !isSuperadmin(actor)) throw new AppError(403, "OVERRIDE_SUPERADMIN_ONLY", "Somente o superadmin pode liberar um app por fora do plano.");
  return sequelize.transaction(async (transaction) => {
    // O plano do parceiro manda: só apps que ocupam vaga (active/suspended) passam pela checagem.
    if (SLOT_STATUSES.includes(fields.status ?? "draft")) await assertPlanAllowsApp(partner.id, { override: overridePlan, actor, transaction });
    const app = await WhiteLabelApp.create({ ...fields, planOverride: !!overridePlan,
      planType: input.planType ?? "limited",
      activationLimit: input.planType === "unlimited" ? null : input.activationLimit,
      status: input.status ?? "draft",
    }, { transaction });
    await audit({ actor, action: "white-label.create", entityType: "white_label_app", entityId: app.id,
      metadata: { partnerId: app.partnerId, appKey: app.appKey, planType: app.planType }, transaction });
    return appSummary(app, 0, partner.status);
  });
}
export async function listApps({ page, pageSize, partnerId, q, status } = {}) {
  // Por padrão a lista principal NÃO mostra apps aguardando autorização/recusados: eles têm aba própria.
  const where = { ...(partnerId ? { partnerId } : {}),
    ...(status ? { status } : { status: { [Op.notIn]: ["pending", "rejected"] } }) };
  if (q) where[Op.or] = [
    { name: { [Op.iLike]: `%${q}%` } }, { appKey: { [Op.iLike]: `%${q}%` } },
  ];
  const { rows, count } = await WhiteLabelApp.findAndCountAll({ where,
    include: [{ model: Partner, attributes: ["id", "name", "kind", "status"] }],
    order: [[status === "pending" ? "firstSeenAt" : "createdAt", "DESC"]], ...pageOf({ page, pageSize }), distinct: true });
  const data = await Promise.all(rows.map(async (app) => ({
    ...appSummary(app, await countActive(app.id), app.Partner?.status),
    partnerName: app.Partner?.name, partnerKind: app.Partner?.kind,
  })));
  return paged(data, count, { page, pageSize });
}
export async function getApp(id, partnerId) {
  const { app, partner } = await checkedApp(id, partnerId);
  return { ...appSummary(app, await countActive(id), partner?.status),
    partnerName: partner?.name ?? null, notes: partnerId ? undefined : app.notes,
    partnerCode: await linkedCodeSummary(app) };
}
export async function updateApp(id, input, actor) {
  return sequelize.transaction(async (transaction) => {
    const { app, partner } = await checkedApp(id, null, { transaction, lock: true });
    if (["pending", "rejected"].includes(app.status)) throw new AppError(409, "APP_NOT_AUTHORIZED", "Autorize o aplicativo antes de editar o contrato.");
    const { overridePlan, ...patch } = input;
    if (overridePlan !== undefined && !isSuperadmin(actor)) throw new AppError(403, "OVERRIDE_SUPERADMIN_ONLY", "Somente o superadmin altera a liberação por fora do plano.");
    const nextOverride = overridePlan ?? app.planOverride;
    const nextStatus = patch.status ?? app.status;
    // Passou a ocupar vaga (ou perdeu o override): reconfere o plano do parceiro.
    const occupiesNow = SLOT_STATUSES.includes(app.status) && !app.planOverride;
    if (SLOT_STATUSES.includes(nextStatus) && !nextOverride && !occupiesNow)
      await assertPlanAllowsApp(app.partnerId, { actor, transaction });
    const nextType = patch.planType ?? app.planType;
    const nextLimit = nextType === "unlimited" ? null : patch.activationLimit ?? app.activationLimit;
    if (nextType === "limited" && (!Number.isInteger(nextLimit) || nextLimit < 1))
      throw new AppError(422, "ACTIVATION_LIMIT_REQUIRED", "Informe o limite de ativações do plano.");
    if (nextType === "limited" && nextLimit < await countActive(id, transaction))
      throw new AppError(409, "LIMIT_BELOW_USAGE", "O limite não pode ser menor que o número de aparelhos ativos.");
    const fields = { ...patch, planOverride: nextOverride, planType: nextType, activationLimit: nextLimit };
    await app.update(fields, { transaction });
    await audit({ actor, action: "white-label.update", entityType: "white_label_app", entityId: app.id,
      metadata: { fields: Object.keys(input), status: app.status, planType: app.planType, activationLimit: nextLimit, planOverride: nextOverride }, transaction });
    return appSummary(app, await countActive(id, transaction), partner?.status);
  });
}
export async function addServer(appId, partnerId, input, actor) {
  const { app } = await checkedApp(appId, partnerId);
  if (app.status === "archived") throw new AppError(409, "APP_ARCHIVED", "Aplicativo arquivado.");
  const baseUrl = xtreamOrigin(input.baseUrl);
  await assertPublicUrl(baseUrl);
  return sequelize.transaction(async (transaction) => {
    const server = await WhiteLabelAppServer.create({ appId, name: input.name,
      baseUrl, priority: input.priority ?? 0, status: input.status ?? "active" }, { transaction });
    await audit({ actor, action: "white-label.server.create", entityType: "white_label_app", entityId: appId,
      metadata: { serverId: server.id }, transaction });
    return server;
  });
}
export async function editServer(appId, serverId, partnerId, input, actor) {
  await checkedApp(appId, partnerId);
  const fields = { ...input };
  if (input.baseUrl != null) {
    fields.baseUrl = xtreamOrigin(input.baseUrl);
    await assertPublicUrl(fields.baseUrl);
  }
  return sequelize.transaction(async (transaction) => {
    const server = await WhiteLabelAppServer.findOne({ where: { id: serverId, appId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!server) throw notFound("Servidor");
    await server.update(fields, { transaction });
    await audit({ actor, action: "white-label.server.update", entityType: "white_label_app", entityId: appId,
      metadata: { serverId, fields: Object.keys(fields) }, transaction });
    return server;
  });
}
export async function removeServer(appId, serverId, partnerId, actor) {
  await checkedApp(appId, partnerId);
  return sequelize.transaction(async (transaction) => {
    const server = await WhiteLabelAppServer.findOne({ where: { id: serverId, appId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!server) throw notFound("Servidor");
    await server.destroy({ transaction });
    await audit({ actor, action: "white-label.server.delete", entityType: "white_label_app", entityId: appId,
      metadata: { serverId }, transaction });
  });
}
export async function listServers(appId, partnerId) {
  await checkedApp(appId, partnerId);
  return WhiteLabelAppServer.findAll({ where: { appId }, order: [["priority", "ASC"], ["createdAt", "ASC"]] });
}
export async function listActivations(appId, partnerId, { page = 1, pageSize = 20 } = {}) {
  await checkedApp(appId, partnerId);
  const { rows, count } = await WhiteLabelAppActivation.findAndCountAll({ where: { appId },
    attributes: ["id", "platform", "status", "activatedAt", "lastSeenAt", "revokedAt"],
    order: [["activatedAt", "DESC"]], ...pageOf({ page, pageSize }) });
  return paged(rows, count, { page, pageSize });
}
export async function changeActivation(appId, activationId, partnerId, action, actor) {
  return sequelize.transaction(async (transaction) => {
    const { app } = await checkedApp(appId, partnerId, { transaction, lock: true });
    const record = await WhiteLabelAppActivation.findOne({ where: { id: activationId, appId }, transaction,
      lock: transaction.LOCK.UPDATE });
    if (!record) throw notFound("Ativação");
    if (action === "restore") {
      if (record.status !== "active") {
        const used = await countActive(appId, transaction);
        if (app.planType === "limited" && used >= app.activationLimit)
          throw new AppError(409, "ACTIVATION_LIMIT", "Limite de aparelhos alcançado.");
      }
      await record.update({ status: "active", revokedAt: null }, { transaction });
    } else {
      await record.update({ status: "revoked", revokedAt: new Date() }, { transaction });
    }
    await audit({ actor, action: `white-label.activation.${action}`, entityType: "white_label_app", entityId: appId,
      metadata: { activationId }, transaction });
    return { id: record.id, status: record.status };
  });
}
export async function recordPayment(appId, input, actor) {
  return sequelize.transaction(async (transaction) => {
    const app = await getOwned(appId, null, { transaction, lock: true });
    if (app.status === "archived") throw new AppError(409, "APP_ARCHIVED", "Não é possível receber por um aplicativo arquivado.");
    const previous = await WhiteLabelAppPayment.findOne({ where: { appId, reference: input.reference }, transaction });
    if (previous) {
      // Uma referência repetida só é idempotente quando representa a MESMA quitação.
      // Não aceitar uma segunda quantia ou duração sob o mesmo comprovante.
      if (previous.months !== input.months || previous.amountCents !== input.amountCents)
        throw new AppError(409, "PAYMENT_REFERENCE_CONFLICT", "Esta referência de pagamento já foi usada com outros valores ou meses.");
      return { payment: previous, duplicate: true };
    }
    const paidThrough = extendMonthlyAccess(app.paidThrough, input.months);
    const payment = await WhiteLabelAppPayment.create({ appId, reference: input.reference,
      months: input.months, amountCents: input.amountCents, notes: input.notes,
      previousPaidThrough: app.paidThrough, paidThrough, createdBy: actor.id }, { transaction });
    await app.update({ paidThrough }, { transaction });
    await audit({ actor, action: "white-label.payment.manual", entityType: "white_label_app", entityId: appId,
      metadata: { reference: input.reference, months: input.months, amountCents: input.amountCents, paidThrough }, transaction });
    return { payment, duplicate: false, paidThrough };
  });
}
export async function listPayments(appId, partnerId) {
  await checkedApp(appId, partnerId);
  return WhiteLabelAppPayment.findAll({ where: { appId }, order: [["paidAt", "DESC"]], limit: 100,
    attributes: ["id", "reference", "months", "amountCents", "paidThrough", "notes", "paidAt"] });
}

/** Comportamento antigo: lista própria do app (white_label_app_servers), em ordem de prioridade. */
async function pickOwnServer(app, { username, password }, codeUnavailable = false) {
  const servers = await WhiteLabelAppServer.findAll({ where: { appId: app.id, status: "active" },
    order: [["priority", "ASC"], ["createdAt", "ASC"]] });
  if (!servers.length) {
    if (codeUnavailable) throw new AppError(503, "APP_CODE_UNAVAILABLE", "O código de servidores do aplicativo está inativo. Contate o responsável.");
    throw new AppError(503, "NO_SERVERS", "O responsável ainda não configurou servidores para o aplicativo.");
  }
  let selected = null;
  let account = null;
  let invalid = 0;
  // Não usar host informado pelo aparelho: somente URLs cadastradas pelo contratante e verificadas anti-SSRF.
  for (const server of servers.slice(0, 6)) {
    const result = await probeAccount({ baseUrl: server.baseUrl, username, password });
    if (result.ok) { selected = server; account = result.account; break; }
    if (result.reason === "invalid") invalid++;
  }
  if (!selected) {
    const validAttempts = Math.min(servers.length, 6);
    if (invalid === validAttempts) throw new AppError(403, "XTREAM_INVALID", "Usuário ou senha inválidos no servidor cadastrado.");
    throw new AppError(503, "XTREAM_UNAVAILABLE", "Nenhum servidor confirmou a conta neste momento.");
  }
  return { mode: "servers", account, baseUrl: selected.baseUrl, providerId: null,
    servers: [selected, ...servers.filter(s => s.id !== selected.id)].map(s => ({ name: s.name, baseUrl: s.baseUrl })) };
}
async function rememberRoute(wlActivationId, providerId) {
  await rememberWhiteLabelRoute(wlActivationId, providerId).catch(e => console.warn("[wl-dns] rota", e.message));
}

/**
 * Login de dispositivo. Recebe credenciais somente em memória para verificar o Xtream.
 * NUNCA grava username/password/M3U. O app preserva as credenciais localmente e consulta o servidor IPTV direto.
 * A instalação deve gerar e persistir um UUID aleatório no primeiro uso.
 */
export async function activateByXtream(appKey, { installationId, username, password, platform }, meta = {}) {
  // App desconhecido: registra como PENDENTE (o superadmin vê no painel) e recusa o login até ser autorizado.
  const app = await WhiteLabelApp.findOne({ where: { appKey } }) ?? (await registerPendingApp(appKey, { platform, ...meta })).app;
  const partner = app.partnerId ? await Partner.findByPk(app.partnerId) : null;
  assertUsableState(app, partner);
  await assertPlanStillIncludesApps(app);
  const installationHash = createHash("sha256").update(`${app.id}\0${installationId}`).digest("hex");
  const source = await dnsSourceFor(app);
  let route;
  if (source.mode === "code") {
    // Pool do código do parceiro: mesma seleção do legado (saúde/latência/emergência + conta confirmada).
    const known = await WhiteLabelAppActivation.findOne({ where: { appId: app.id, installationHash }, attributes: ["id", "status"] });
    if (known?.status === "revoked") throw new AppError(403, "DEVICE_REVOKED", "Este aparelho foi removido pelo administrador.");
    route = { mode: "code", ...(await pickCodeRoute({ code: source.code, wlActivationId: known?.id ?? null, credentials: { username, password }, login: true })) };
  } else {
    route = await pickOwnServer(app, { username, password }, source.codeUnavailable);
  }
  const activation = await sequelize.transaction(async (transaction) => {
    // Trava a LINHA DO APP antes de contar as vagas: duas TVs simultâneas não ultrapassam o limite.
    const locked = await WhiteLabelApp.findByPk(app.id, { transaction, lock: transaction.LOCK.UPDATE });
    const currentPartner = locked.partnerId ? await Partner.findByPk(locked.partnerId, { transaction }) : null;
    if (effectiveAppState(locked, currentPartner?.status) !== "active")
      throw new AppError(403, "APP_SUBSCRIPTION_INACTIVE", "Assinatura indisponível.");
    let existing = await WhiteLabelAppActivation.findOne({ where: { appId: app.id, installationHash },
      transaction, lock: transaction.LOCK.UPDATE });
    if (existing?.status === "revoked") throw new AppError(403, "DEVICE_REVOKED", "Este aparelho foi removido pelo administrador.");
    if (!existing) {
      const used = await countActive(app.id, transaction);
      if (locked.planType === "limited" && used >= locked.activationLimit)
        throw new AppError(409, "ACTIVATION_LIMIT", "O plano do aplicativo atingiu o limite de ativações.");
      existing = await WhiteLabelAppActivation.create({ appId: app.id, installationHash, platform,
        status: "active", activatedAt: new Date(), lastSeenAt: new Date() }, { transaction });
    } else {
      // Telemetria econômica: atualiza a última sessão só se passaram 5 minutos.
      if (!existing.lastSeenAt || Date.now() - new Date(existing.lastSeenAt).getTime() > 300_000)
        await existing.update({ lastSeenAt: new Date(), platform }, { transaction });
    }
    return existing;
  });
  if (route.mode === "code") await rememberRoute(activation.id, route.providerId);
  // Retorna os servidores (sem credenciais) para fallback no PLAYER. providerId só existe no modo "code".
  return { app: { name: app.name, appKey: app.appKey, logoUrl: app.logoUrl },
    activation: { id: activation.id, status: activation.status, planType: app.planType },
    account: route.account, selectedBaseUrl: route.baseUrl, selectedProviderId: route.providerId ?? null, routeMode: route.mode,
    servers: route.servers,
    expiresAt: app.paidThrough, sessionToken: sessionTokenFor(app, activation),
    refreshAfterSeconds: WHITE_LABEL_RECHECK_SECONDS };
}

/**
 * Heartbeat leve: valida o contrato e a ativação SEM receber novamente usuário/senha Xtream.
 * O player é responsável por interromper a reprodução se a validação falhar ou o token expirar.
 */
export async function validateAppSession(appKey, sessionToken) {
  const payload = verifyJwt(sessionToken, "white_label_app");
  const app = await WhiteLabelApp.findOne({ where: { appKey } });
  if (!app || payload.appId !== app.id) throw new AppError(401, "INVALID_TOKEN", "Sessão do aplicativo inválida.");
  if (!Number.isInteger(payload.authAt) || Math.floor(Date.now() / 1000) - payload.authAt >= WHITE_LABEL_REAUTH_SECONDS)
    throw new AppError(401, "REAUTH_REQUIRED", "Valide novamente seu usuário e senha IPTV.");
  const partner = app.partnerId ? await Partner.findByPk(app.partnerId) : null;
  assertUsableState(app, partner);
  await assertPlanStillIncludesApps(app);
  const activation = await WhiteLabelAppActivation.findOne({ where: { id: payload.activationId, appId: app.id, status: "active" } });
  if (!activation) throw new AppError(403, "DEVICE_REVOKED", "Ativação deste aparelho não está autorizada.");
  if (!activation.lastSeenAt || Date.now() - new Date(activation.lastSeenAt).getTime() > 300_000)
    await activation.update({ lastSeenAt: new Date() });
  // Rede de segurança caso o aviso em tempo real se perca: o app compara com o DNS que está usando
  // e, se diferente, pede a rota nova em /route. Sem credenciais aqui.
  const source = await dnsSourceFor(app);
  const route = source.mode === "code"
    ? { mode: "code", ...(await currentCodeRoute(source.code, activation.id)) }
    : { mode: "servers", providerId: null, baseUrl: null };
  return { authorized: true, sessionToken: sessionTokenFor(app, activation, payload.authAt),
    refreshAfterSeconds: WHITE_LABEL_RECHECK_SECONDS, expiresAt: app.paidThrough, route };
}

/** Sessão válida (token + app usável + instalação ativa). Usado por /route e pelo canal em tempo real. */
export async function sessionContext(appKey, sessionToken) {
  const payload = verifyJwt(sessionToken, "white_label_app");
  const app = await WhiteLabelApp.findOne({ where: { appKey } });
  if (!app || payload.appId !== app.id) throw new AppError(401, "INVALID_TOKEN", "Sessão do aplicativo inválida.");
  if (!Number.isInteger(payload.authAt) || Math.floor(Date.now() / 1000) - payload.authAt >= WHITE_LABEL_REAUTH_SECONDS)
    throw new AppError(401, "REAUTH_REQUIRED", "Valide novamente seu usuário e senha IPTV.");
  const partner = app.partnerId ? await Partner.findByPk(app.partnerId) : null;
  assertUsableState(app, partner);
  await assertPlanStillIncludesApps(app);
  const activation = await WhiteLabelAppActivation.findOne({ where: { id: payload.activationId, appId: app.id, status: "active" } });
  if (!activation) throw new AppError(403, "DEVICE_REVOKED", "Ativação deste aparelho não está autorizada.");
  return { app, partner, activation, payload };
}

/**
 * Rota de DNS para uma instalação já logada. O app envia usuário/senha a partir do próprio registro do Roku:
 * usados SÓ em memória para confirmar a conta no DNS candidato (nunca gravados, nunca registrados em log).
 * reportFailed=true: o app diz que o DNS atual falhou; ele é evitado nesta escolha (não grava nada).
 */
export async function routeForSession(appKey, { sessionToken, username, password, reportFailed = false }) {
  const { app, activation } = await sessionContext(appKey, sessionToken);
  const source = await dnsSourceFor(app);
  const credentials = { username, password };
  if (source.mode === "code") {
    const current = reportFailed ? await currentCodeRoute(source.code, activation.id) : { providerId: null };
    const route = await pickCodeRoute({ code: source.code, wlActivationId: activation.id, credentials,
      avoidProviderId: current.providerId || null });
    return { mode: "code", providerId: route.providerId, baseUrl: route.baseUrl, changed: route.changed,
      servers: route.servers };
  }
  const route = await pickOwnServer(app, credentials, source.codeUnavailable);
  return { mode: "servers", providerId: null, baseUrl: route.baseUrl, changed: null, servers: route.servers };
}
export async function publicAppInfo(appKey) {
  const app = await WhiteLabelApp.findOne({ where: { appKey }, attributes: ["name", "appKey", "logoUrl", "status"] });
  if (!app || app.status === "archived") throw notFound("Aplicativo");
  return { name: app.name, appKey: app.appKey, logoUrl: app.logoUrl };
}

// ---------------------------------------------------------------------------------------------------------------
// Autorização de apps: o app se anuncia (pending) -> o superadmin escolhe o parceiro e o plano -> o parceiro define os DNS.
// ---------------------------------------------------------------------------------------------------------------
function assertUsableState(app, partner) {
  const state = effectiveAppState(app, partner?.status);
  if (state === "active") return;
  if (state === "pending") throw new AppError(403, "APP_PENDING_AUTHORIZATION", "Aplicativo aguardando autorização. Contate o responsável pelo serviço.");
  if (state === "rejected") throw new AppError(403, "APP_REJECTED", "Aplicativo não autorizado. Contate o responsável pelo serviço.");
  throw new AppError(403, "APP_SUBSCRIPTION_INACTIVE", "Aplicativo indisponível. Contate o responsável pelo serviço.");
}
const digest = (value) => createHash("sha256").update(String(value ?? "")).digest();
// Configuração lida a cada chamada (variáveis de ambiente):
//   WL_REGISTRATION_KEY   segredo opcional embutido no app (cabeçalho X-App-Registration-Key). Sem ele, qualquer appKey novo pode virar "pendente".
//   WL_MAX_PENDING_APPS   teto de apps pendentes ao mesmo tempo (padrão 100), contra quem tenta lotar a fila.
const registrationSecret = () => process.env.WL_REGISTRATION_KEY || "";
const maxPendingApps = () => Math.min(Math.max(Number.parseInt(process.env.WL_MAX_PENDING_APPS || "100", 10) || 100, 1), 5000);
function registrationKeyOk(provided) {
  const expected = registrationSecret();
  return !expected || timingSafeEqual(digest(provided), digest(expected));
}

/** Cria (uma única vez) o registro PENDENTE de um app desconhecido; se já existe, só atualiza o último contato. */
export async function registerPendingApp(appKey, { platform = null, appName = null, ip = null, registrationKey = null } = {}) {
  const existing = await WhiteLabelApp.findOne({ where: { appKey } });
  if (existing) {
    if (!existing.lastSeenAt || Date.now() - new Date(existing.lastSeenAt).getTime() > 300_000)
      await existing.update({ lastSeenAt: new Date(), ...(existing.platform ? {} : { platform }) });
    return { app: existing, created: false };
  }
  // Resposta idêntica à de app inexistente: quem não tem a chave não descobre que o registro automático existe.
  if (!registrationKeyOk(registrationKey)) throw notFound("Aplicativo");
  if (await WhiteLabelApp.count({ where: { status: "pending" } }) >= maxPendingApps())
    throw new AppError(429, "TOO_MANY_PENDING_APPS", "Há muitos aplicativos aguardando autorização. Tente novamente mais tarde.");
  const now = new Date();
  let app, created = true;
  try {
    app = await WhiteLabelApp.create({ appKey, name: String(appName || appKey).trim().slice(0, 120) || appKey, status: "pending",
      planType: "unlimited", activationLimit: null, platform, firstSeenIp: ip ? String(ip).slice(0, 64) : null, firstSeenAt: now, lastSeenAt: now });
  } catch (error) {
    if (error?.name !== "SequelizeUniqueConstraintError") throw error;
    app = await WhiteLabelApp.findOne({ where: { appKey } }); created = false; // corrida: outra TV registrou primeiro
  }
  if (created) {
    await audit({ actor: { type: "device", id: null, ip }, action: "white-label.pending.registered", entityType: "white_label_app", entityId: app.id,
      metadata: { appKey, platform } });
    broadcastChange({ topic: "white-label" }); // o painel do superadmin atualiza a fila sem recarregar
  }
  return { app, created };
}

/** Chamado pelo app ao abrir: informa em que pé está a autorização, sem exigir usuário e senha. */
export async function appHello(appKey, meta = {}) {
  const { app } = await registerPendingApp(appKey, meta);
  const partner = app.partnerId ? await Partner.findByPk(app.partnerId) : null;
  const state = effectiveAppState(app, partner?.status);
  let hasServers = false;
  if (state === "active" || state === "payment_required") {
    const source = await dnsSourceFor(app);
    hasServers = source.mode === "code"
      ? (await serversForCode(source.code, { emergency: true })).length > 0
      : (await WhiteLabelAppServer.count({ where: { appId: app.id, status: "active" } })) > 0;
  }
  const messages = {
    pending: "Aplicativo aguardando autorização.", rejected: "Aplicativo não autorizado.",
    active: hasServers ? "" : "Aguardando o responsável configurar os servidores.",
  };
  return { state, authorized: state === "active", hasServers, name: app.name, message: messages[state] ?? "Aplicativo indisponível." };
}

export async function pendingCount() {
  return { count: await WhiteLabelApp.count({ where: { status: "pending" } }) };
}

/** Superadmin autoriza: define o parceiro dono, o plano do app e se passa por cima do plano do parceiro. */
export async function authorizeApp(id, input, actor) {
  if (input.overridePlan && !isSuperadmin(actor)) throw new AppError(403, "OVERRIDE_SUPERADMIN_ONLY", "Somente o superadmin pode liberar um app por fora do plano.");
  const partner = await Partner.findByPk(input.partnerId);
  if (!partner || partner.status === "deleted") throw notFound("Parceiro ou revenda");
  return sequelize.transaction(async (transaction) => {
    const app = await WhiteLabelApp.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!app) throw notFound("Aplicativo");
    if (!["pending", "rejected"].includes(app.status)) throw new AppError(409, "APP_NOT_PENDING", "Este aplicativo já foi autorizado.");
    // O plano do parceiro manda; só o superadmin passa por cima (overridePlan).
    await assertPlanAllowsApp(partner.id, { override: !!input.overridePlan, actor, transaction });
    const planType = input.planType ?? "unlimited";
    if (planType === "limited" && !(Number.isInteger(input.activationLimit) && input.activationLimit >= 1))
      throw new AppError(422, "ACTIVATION_LIMIT_REQUIRED", "Informe o limite de ativações do plano.");
    await app.update({ partnerId: partner.id, name: input.name ?? app.name, status: "active", planType,
      activationLimit: planType === "unlimited" ? null : input.activationLimit,
      billingExempt: input.billingExempt ?? true, monthlyFeeCents: input.monthlyFeeCents ?? 0, paidThrough: input.paidThrough ?? null,
      planOverride: !!input.overridePlan, authorizedAt: new Date(), authorizedBy: actor.id ?? null }, { transaction });
    await audit({ actor, action: "white-label.authorize", entityType: "white_label_app", entityId: app.id,
      metadata: { partnerId: partner.id, appKey: app.appKey, planType, planOverride: !!input.overridePlan, billingExempt: app.billingExempt }, transaction });
    return appSummary(app, 0, partner.status);
  });
}

export async function rejectApp(id, actor) {
  return sequelize.transaction(async (transaction) => {
    const app = await WhiteLabelApp.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!app) throw notFound("Aplicativo");
    if (app.status !== "pending") throw new AppError(409, "APP_NOT_PENDING", "Somente aplicativos pendentes podem ser recusados.");
    await app.update({ status: "rejected" }, { transaction });
    await audit({ actor, action: "white-label.reject", entityType: "white_label_app", entityId: app.id, metadata: { appKey: app.appKey }, transaction });
    return appSummary(app, 0, null);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Código do app: o PARCEIRO dono do app escolhe um código DELE; o app passa a usar o pool de DNS e o failover do código.
// O superadmin só vê (não escolhe). O cliente final nunca vê nem digita código.
// ---------------------------------------------------------------------------------------------------------------
export async function listAppCodeOptions(id, partnerId) {
  const { app } = await checkedApp(id, partnerId);
  if (!app.partnerId) throw new AppError(409, "APP_NOT_AUTHORIZED", "Aplicativo ainda não autorizado.");
  return { enabled: wlCodeDnsEnabled(), current: app.partnerCodeId ?? null, codes: await codeOptionsFor(app.partnerId) };
}

export async function setAppCode(id, partnerId, partnerCodeId, actor) {
  if (!partnerId) throw new AppError(403, "PARTNER_ONLY", "Somente o parceiro dono do aplicativo escolhe o código.");
  const result = await sequelize.transaction(async (transaction) => {
    const app = await getOwned(id, partnerId, { transaction, lock: true });
    if (["pending", "rejected"].includes(app.status)) throw new AppError(409, "APP_NOT_AUTHORIZED", "Aplicativo ainda não autorizado.");
    if (app.status === "archived") throw new AppError(409, "APP_ARCHIVED", "Aplicativo arquivado.");
    const previous = app.partnerCodeId ?? null;
    if (partnerCodeId) {
      // Mesma resposta para código inexistente e código de outro parceiro: não revela códigos alheios.
      const code = await PartnerCode.findOne({ where: { id: partnerCodeId, partnerId: app.partnerId, deletedAt: null },
        transaction, lock: transaction.LOCK.SHARE });
      if (!code) throw new AppError(422, "INVALID_APP_CODE", "Escolha um código da sua conta.");
      if (code.status !== "active" || (code.expiresAt && new Date(code.expiresAt) <= new Date()))
        throw new AppError(422, "CODE_INACTIVE", "Este código está inativo ou vencido.");
    }
    if (previous === (partnerCodeId ?? null)) return { app, previous, changed: false };
    await app.update({ partnerCodeId: partnerCodeId ?? null }, { transaction });
    await audit({ actor, action: "white-label.code.set", entityType: "white_label_app", entityId: app.id,
      metadata: { previousCodeId: previous, partnerCodeId: partnerCodeId ?? null }, transaction });
    return { app, previous, changed: true };
  });
  if (result.changed) {
    if (result.previous) invalidateServerPools(result.previous);
    if (partnerCodeId) invalidateServerPools(partnerCodeId);
    broadcastChange({ topic: "white-label" });
  }
  return getApp(id, partnerId);
}
