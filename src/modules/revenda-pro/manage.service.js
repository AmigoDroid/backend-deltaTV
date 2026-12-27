import { Op, QueryTypes, UniqueConstraintError } from "sequelize";
import { sequelize, Partner, PartnerProvider, PartnerCode, Activation, AdminUser, ResellerClient } from "../../db/models/index.js";
import { alertLater, credits as nCredits, day, money, months as nMonths } from "../notifications/alerts.service.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { hashPassword, verifyPassword } from "../../shared/crypto.js";
import { creditMove, creditBalanceOf } from "../credits/credit-ledger.js";
import { revokeAllSessions } from "../auth/auth.service.js";
import { disconnectAdminUser, disconnectPartner, broadcastChange } from "../../realtime/socket.js";
import { clearMirrorAuth } from "../mirror/mirror.cache.js";
import { clearContractAccessCache } from "../access/access.service.js";
import { clearResolutionCache } from "../provider-monitor/resolve.service.js";
import { broadcastExpiryForClient } from "../clients/expiry-notice.service.js";
import { listClients } from "../clients/client.service.js";
import { changePartnerStatus } from "../partners/partner.service.js";
import { changeActivation } from "../devices/device.service.js";
import { deletePartnerAsSuper } from "../admin-deletion.service.js";
import { randomNumericCode } from "../partners/short-code.js";
import { addCalendarMonths } from "./panel.policy.js";
import { getPanelSettings } from "./settings.service.js";
import * as accounts from "./revenda-pro.service.js";
import { featuresOf } from "../features/features.service.js";
import { DELTATV_NETWORK } from "./network.service.js";
import { iconsOf, monthOf, networksOf, pathOf } from "./network-stats.service.js";

/**
 * Controle do Revenda Pro pelo admin. TODA função recebe `scope`: undefined = Superadmin (qualquer rede);
 * um id = só contas cuja rede é daquele Admin. Conta de outra rede responde 404.
 */
const select = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
const execute = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.RAW });
const inScope = (partner, scope) => scope === undefined || partner.ownerAdminId === scope;

function invalidate(partnerIds = []) {
  clearMirrorAuth(); clearContractAccessCache(); clearResolutionCache();
  for (const id of partnerIds) disconnectPartner(id);
  broadcastChange({ topic: "partners" });
}

async function accountOf(id, scope, options = {}) {
  const partner = await accounts.loadPanelAccount(id, options);
  if (!inScope(partner, scope)) throw notFound("Revenda");
  return partner;
}

/** A conta e tudo que está abaixo dela. */
async function subtree(id, transaction) {
  const rows = await select(`WITH RECURSIVE tree AS (
      SELECT id, 0 AS depth FROM partners WHERE id=:id
      UNION ALL SELECT p.id, t.depth+1 FROM partners p JOIN tree t ON p.parent_partner_id=t.id
        WHERE p.panel_plan IS NOT NULL AND p.status<>'deleted' AND t.depth<50
    ) SELECT id FROM tree ORDER BY depth`, { id }, transaction);
  return rows.map((r) => r.id);
}

const cancelOpenOrders = (partnerId, transaction) =>
  execute(`UPDATE revenda_pro_orders SET status='cancelled' WHERE partner_id=:partnerId AND status IN ('pending','claimed')`, { partnerId }, transaction);

/* ---------- Ficha completa ---------- */

export async function accountDetail(id, scope) {
  const p = await accountOf(id, scope);
  const [overview, credits, children, providers, codes, devices, ledger, [money], parent, payments] = await Promise.all([
    accounts.overview(id), creditBalanceOf(id),
    select(`SELECT id, name, contact_email AS email, distribution_role AS role, status, ends_at AS "endsAt" FROM partners
      WHERE parent_partner_id=:id AND panel_plan IS NOT NULL AND status<>'deleted' ORDER BY name`, { id }),
    PartnerProvider.findAll({ where: { partnerId: id, deletedAt: null }, attributes: ["id", "name", "baseUrl", "status"], order: [["name", "ASC"]] }),
    PartnerCode.findAll({ where: { partnerId: id }, attributes: ["id", "code", "label", "status", "providerId"], order: [["createdAt", "DESC"]], limit: 100 }),
    select(`SELECT a.id, a.mac, a.status, a.activated_at AS "activatedAt", d.platform, d.last_seen_at AS "lastSeenAt",
        pr.name AS provider, c.name AS client
      FROM activations a JOIN devices d ON d.id=a.device_id
      LEFT JOIN partner_providers pr ON pr.id=a.provider_id
      LEFT JOIN reseller_clients c ON c.partner_id=a.partner_id AND c.mac=a.mac
      WHERE a.partner_id=:id AND a.status<>'revoked' ORDER BY a.activated_at DESC LIMIT 500`, { id }),
    select(`SELECT kind, delta, balance_after AS "balanceAfter", note, actor_name AS actor, created_at AS at
      FROM credit_ledger WHERE partner_id=:id ORDER BY created_at DESC, id DESC LIMIT 50`, { id }),
    select(`SELECT
        (SELECT COALESCE(sum(price_cents),0)::bigint FROM reseller_clients WHERE partner_id=:id AND (group_id IS NULL OR group_id=id)) AS monthly,
        (SELECT COALESCE(sum(amount_cents),0)::bigint FROM revenda_pro_orders WHERE partner_id=:id AND status='paid' AND kind NOT IN ('monthly','panel_extra')) AS orders,
        (SELECT COALESCE(sum(amount_cents),0)::bigint FROM revenda_pro_orders WHERE partner_id=:id AND status='paid' AND kind IN ('monthly','panel_extra'))
          + (SELECT COALESCE(sum(amount_cents),0)::bigint FROM pix_charges WHERE partner_id=:id AND status='paid' AND purpose IN ('panel','extra')) AS fees,
        (SELECT COALESCE(sum(amount_cents),0)::bigint FROM pix_charges WHERE partner_id=:id AND status='paid' AND purpose='credit') AS pix`, { id }),
    p.parentPartnerId ? Partner.findByPk(p.parentPartnerId, { attributes: ["id", "name"] }) : null,
    select(`SELECT o.id, o.created_at AS at, o.kind, o.method, o.status, o.credits, o.amount_cents AS "amountCents",
        buyer.name AS buyer, seller.name AS seller, (o.seller_partner_id=:id) AS sale
      FROM revenda_pro_orders o JOIN partners buyer ON buyer.id=o.partner_id LEFT JOIN partners seller ON seller.id=o.seller_partner_id
      WHERE o.partner_id=:id OR o.seller_partner_id=:id ORDER BY o.created_at DESC LIMIT 50`, { id }),
  ]);
  const [networks, months, path, icons] = await Promise.all([networksOf([id]), monthOf([id]), pathOf(id), iconsOf([p])]);
  return {
    network: networks.get(id), month: months.get(id), path, // rede abaixo, por degrau; movimento do mês; do topo até quem está acima
    account: { ...overview, credits, createdAt: p.createdAt, icon: icons.get(id), beta: (await featuresOf(id)).beta, parent: parent ? { id: parent.id, name: parent.name } : null, networkId: p.ownerAdminId },
    finance: { clientsMonthlyCents: Number(money.monthly), creditsBoughtCents: Number(money.orders) + Number(money.pix), feesPaidCents: Number(money.fees) },
    children, providers, codes, devices, ledger, payments,
  };
}

export async function accountClients(id, scope, query) {
  await accountOf(id, scope);
  return listClients({ partnerId: id, ...query });
}

/** Contas da mesma rede: destinos possíveis para mover conta ou clientes. `all` (só Superadmin): contas de todas as redes. */
export async function targets(id, scope, all = false) {
  const p = await accountOf(id, scope);
  const everywhere = all && scope === undefined;
  const rows = await select(`SELECT p.id, p.name, p.contact_email AS email, p.distribution_role AS role, p.owner_admin_id AS "networkId",
      COALESCE(u.name, 'DeltaTV') AS "networkName"
    FROM partners p LEFT JOIN admin_users u ON u.id=p.owner_admin_id
    WHERE p.panel_plan IS NOT NULL AND p.status='active' AND p.id<>:id ${everywhere ? "" : "AND p.owner_admin_id IS NOT DISTINCT FROM :owner"}
    ORDER BY p.name LIMIT 2000`, { id, owner: p.ownerAdminId });
  const below = new Set(await subtree(id));
  return { data: rows.map((r) => ({ ...r, below: below.has(r.id), otherNetwork: (r.networkId ?? null) !== (p.ownerAdminId ?? null) })) };
}

/* ---------- Cadastro, acesso e papel ---------- */

export async function updateAccount(id, { name, email, phone }, actor, scope) {
  await sequelize.transaction(async (transaction) => {
    const p = await accountOf(id, scope, { transaction, lock: transaction.LOCK.UPDATE });
    const user = await AdminUser.findOne({ where: { partnerId: id, role: "partner" }, transaction, order: [["createdAt", "ASC"]] });
    const patch = {};
    if (name) Object.assign(patch, { name, contactName: name });
    if (phone !== undefined) patch.contactPhone = phone || null;
    if (email && email.toLowerCase() !== p.contactEmail?.toLowerCase()) {
      const value = email.toLowerCase();
      const taken = await select(`SELECT 1 FROM admin_users WHERE lower(email)=:value LIMIT 1`, { value }, transaction);
      if (taken.length) throw new AppError(409, "EMAIL_IN_USE", "Já existe uma conta com este e-mail.");
      patch.contactEmail = value;
      if (user) await user.update({ email: value }, { transaction });
    }
    await p.update(patch, { transaction });
    if (name && user) await user.update({ name }, { transaction });
    await audit({ actor, action: "revenda.account.update", entityType: "partner", entityId: id, metadata: { fields: Object.keys(patch) }, transaction });
  });
  invalidate();
  return accountDetail(id, scope);
}

/** Configurações > Meus dados: a própria revenda edita nome, telefone e e-mail de acesso (este pede a senha atual). */
export async function updateSelf(partnerId, userId, { name, phone, email, currentPassword }, actor) {
  await sequelize.transaction(async (transaction) => {
    const p = await Partner.findByPk(partnerId, { transaction, lock: transaction.LOCK.UPDATE });
    const user = await AdminUser.findByPk(userId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!p || !user || user.partnerId !== partnerId) throw notFound("Conta");
    const patch = {};
    if (name) Object.assign(patch, { name, contactName: name });
    if (phone !== undefined) patch.contactPhone = phone || null;
    const value = email?.toLowerCase();
    const emailChanged = value && value !== user.email.toLowerCase();
    if (emailChanged) {
      if (!currentPassword || !(await verifyPassword(currentPassword, user.passwordHash))) throw new AppError(400, "INVALID_CREDENTIALS", "Senha atual incorreta.");
      const taken = await select(`SELECT 1 FROM admin_users WHERE lower(email)=:value AND id<>:me LIMIT 1`, { value, me: userId }, transaction);
      if (taken.length) throw new AppError(409, "EMAIL_IN_USE", "Já existe uma conta com este e-mail.");
      patch.contactEmail = value;
    }
    if (Object.keys(patch).length) await p.update(patch, { transaction });
    const u = {};
    if (name) u.name = name;
    if (emailChanged) u.email = value;
    if (Object.keys(u).length) await user.update(u, { transaction });
    await audit({ actor, action: "revenda.self.update", entityType: "partner", entityId: partnerId, metadata: { fields: [...Object.keys(patch), ...(emailChanged ? ["loginEmail"] : [])] }, transaction });
  });
  invalidate();
  return { ok: true };
}

export async function setPassword(id, password, actor, scope) {
  const passwordHash = await hashPassword(password);
  const userIds = await sequelize.transaction(async (transaction) => {
    await accountOf(id, scope, { transaction });
    const users = await AdminUser.findAll({ where: { partnerId: id, role: "partner" }, transaction, lock: transaction.LOCK.UPDATE });
    for (const user of users) {
      await user.update({ passwordHash, failedLogins: 0, lockedUntil: null, passwordResetHash: null }, { transaction });
      await revokeAllSessions(user.id, transaction);
    }
    await audit({ actor, action: "revenda.account.password", entityType: "partner", entityId: id, transaction });
    return users.map((u) => u.id);
  });
  userIds.forEach(disconnectAdminUser);
  return { ok: true };
}

export async function setRole(id, role, actor, scope) {
  await sequelize.transaction(async (transaction) => {
    const p = await accountOf(id, scope, { transaction, lock: transaction.LOCK.UPDATE });
    if (p.distributionRole === role) return;
    if (role === "reseller") {
      if (!p.parentPartnerId) throw new AppError(409, "TOP_MUST_BE_MASTER", "Mova a conta para baixo de um Master antes de deixá-la como revenda.");
      if ((await subtree(id, transaction)).length > 1) throw new AppError(409, "HAS_NETWORK", "Mova as revendas abaixo desta conta antes de rebaixá-la.");
      if ((await creditBalanceOf(id, transaction)) > 0) throw new AppError(409, "HAS_CREDITS", "Zere os créditos desta conta antes de rebaixá-la.");
    }
    await p.update({ distributionRole: role }, { transaction });
    await cancelOpenOrders(id, transaction);
    await audit({ actor, action: "revenda.account.role", entityType: "partner", entityId: id, metadata: { role }, transaction });
  });
  invalidate();
  return accountDetail(id, scope);
}

/**
 * Muda a conta de lugar (leva junto a rede abaixo dela). parentId nulo = topo da rede (vira Master).
 * `networkId` (só Superadmin) troca a conta e a rede abaixo para outra rede.
 */
export async function moveAccount(id, { parentId, networkId }, actor, scope) {
  if (networkId !== undefined && scope !== undefined) throw new AppError(403, "SUPERADMIN_ONLY", "Somente a DeltaTV move contas entre redes.");
  await sequelize.transaction(async (transaction) => {
    await execute(`SELECT pg_advisory_xact_lock(hashtext('revenda-pro:tree'))`, {}, transaction);
    const p = await accountOf(id, scope, { transaction, lock: transaction.LOCK.UPDATE });
    const tree = await subtree(id, transaction);
    let owner = p.ownerAdminId;
    if (parentId) {
      if (tree.includes(parentId)) throw new AppError(409, "CYCLE", "Não é possível mover a conta para dentro da própria rede.");
      const parent = await accountOf(parentId, scope, { transaction, lock: transaction.LOCK.UPDATE });
      if (parent.distributionRole !== "master") throw new AppError(409, "TARGET_NOT_MASTER", "Esta conta está com a criação de revendas bloqueada e não pode receber contas abaixo dela.");
      if (scope !== undefined && parent.ownerAdminId !== p.ownerAdminId) throw notFound("Revenda");
      owner = parent.ownerAdminId;
    } else if (networkId !== undefined) {
      owner = networkId === DELTATV_NETWORK ? null : networkId;
      if (owner && !(await AdminUser.count({ where: { id: owner, role: "admin" }, transaction }))) throw notFound("Rede");
    }
    const changedNetwork = owner !== p.ownerAdminId;
    const previousParent = p.parentPartnerId ?? null;
    await p.update({ parentPartnerId: parentId ?? null, ...(parentId ? {} : { distributionRole: "master" }) }, { transaction });
    if (changedNetwork) {
      await Partner.update({ ownerAdminId: owner }, { where: { id: tree }, transaction });
      const rules = await getPanelSettings(owner, transaction);
      await Partner.update({ deviceLimit: rules.trialClientLimit }, { where: { id: tree, panelPlan: "trial" }, transaction });
      await Partner.update({ panelGraceDays: rules.graceDays }, { where: { id: tree, panelPlan: "paid" }, transaction });
    }
    // Pedidos em aberto apontam para quem recebia antes: não valem no lugar novo.
    if (changedNetwork || (parentId ?? null) !== previousParent) await cancelOpenOrders(id, transaction);
    await audit({ actor, action: "revenda.account.move", entityType: "partner", entityId: id,
      metadata: { parentId: parentId ?? null, from: previousParent, networkId: owner, accounts: tree.length }, transaction });
  });
  invalidate();
  return accountDetail(id, scope);
}

/** Bloqueia ou reativa; com includeNetwork vale também para todas as contas abaixo. */
export async function setStatus(id, { action, reason, includeNetwork }, actor, scope) {
  const p = await accountOf(id, scope);
  const ids = includeNetwork ? await subtree(id) : [id];
  let changed = 0;
  for (const partnerId of ids) {
    try {
      await changePartnerStatus(partnerId, action, { reason }, actor, scope === undefined ? undefined : p.ownerAdminId);
      changed++;
    } catch (error) {
      // Na ação em rede, quem já está no estado pedido é apenas pulado.
      if (error.code !== "INVALID_STATE" || ids.length === 1) throw error;
    }
  }
  invalidate(ids);
  return { changed, total: ids.length };
}

/* ---------- Prazo e créditos ---------- */

export async function grantMonths(id, months, actor, scope) {
  await accountOf(id, scope);
  return accounts.grantMonths(id, months, actor);
}

/** Define o vencimento (aumenta ou reduz o prazo). */
export async function setExpiry(id, endsAt, actor, scope) {
  await sequelize.transaction(async (transaction) => {
    const p = await accountOf(id, scope, { transaction, lock: transaction.LOCK.UPDATE });
    const end = new Date(endsAt);
    const settings = await getPanelSettings(p.ownerAdminId, transaction);
    const previous = p.endsAt;
    await p.update({
      endsAt: end, panelPlan: "paid", panelGraceDays: settings.graceDays, deviceLimit: null,
      ...(new Date(p.startsAt) >= end ? { startsAt: new Date(end.getTime() - 86_400_000) } : {}),
    }, { transaction });
    await audit({ actor, action: "revenda.account.expiry", entityType: "partner", entityId: id, metadata: { from: previous, to: end }, transaction });
  });
  invalidate();
  return accountDetail(id, scope);
}

export async function adjustCredits(id, { delta, note }, actor, scope) {
  const balance = await sequelize.transaction(async (transaction) => {
    await accountOf(id, scope, { transaction, lock: transaction.LOCK.UPDATE });
    const value = await creditMove(transaction, { partnerId: id, delta, kind: "adjust", note, actor });
    await audit({ actor, action: "revenda.credits.adjust", entityType: "partner", entityId: id, metadata: { delta, note }, transaction });
    return value;
  });
  if (delta > 0) alertLater(id, { kind: "credits", severity: "success", link: "#/creditos",
    title: `Você recebeu ${nCredits(delta)}`, message: `A DeltaTV adicionou ${nCredits(delta)} na sua conta${note ? ` (${note})` : ""}.` });
  return { credits: balance };
}

export async function removeAccount(id, input, actor, scope) {
  await accountOf(id, scope);
  if ((await subtree(id)).length > 1) throw new AppError(409, "HAS_NETWORK", "Mova ou exclua primeiro as revendas abaixo desta conta.");
  return deletePartnerAsSuper(id, { ...input, deleteClients: true, deleteDevices: true }, actor, scope);
}

/* ---------- Aparelhos e clientes ---------- */

export async function deviceAction(id, activationId, { action, reason }, actor, scope) {
  await accountOf(id, scope);
  if (!(await Activation.count({ where: { id: activationId, partnerId: id } }))) throw notFound("Aparelho");
  await changeActivation(activationId, action, { reason, actor, scope: scope === undefined ? {} : { ownerAdminId: scope }, blockedBy: "admin" });
  return { ok: true };
}

export async function removeClient(id, clientId, actor, scope) {
  await accountOf(id, scope);
  const client = await ResellerClient.findOne({ where: { id: clientId, partnerId: id } });
  if (!client) throw notFound("Cliente");
  await client.destroy();
  broadcastExpiryForClient(id, client.mac.trim());
  await audit({ actor, action: "revenda.client.delete", entityType: "reseller_client", entityId: clientId, metadata: { partnerId: id, mac: client.mac.trim() } });
  return { ok: true };
}

/** DNS equivalente na conta de destino (mesmo endereço); copia quando ainda não existe. */
async function providerFor(targetId, source, cache, transaction) {
  if (!source) return null;
  if (cache.has(source.id)) return cache.get(source.id);
  // Mesmo DNS = mesmo endereço, ignorando maiúsculas, espaços e "/" no final (http://x:80/ == HTTP://x:80).
  const norm = (u) => String(u || "").trim().toLowerCase().replace(/\/+$/, "");
  let provider = (await PartnerProvider.findAll({ where: { partnerId: targetId, deletedAt: null }, order: [["createdAt", "ASC"]], transaction }))
    .find((p) => norm(p.baseUrl) === norm(source.baseUrl)) ?? null;
  provider ??= await PartnerProvider.create({
    partnerId: targetId, name: source.name, baseUrl: source.baseUrl, playlistTemplate: source.playlistTemplate,
    deliveryMode: source.deliveryMode, priority: source.priority, status: source.status,
  }, { transaction });
  cache.set(source.id, provider);
  return provider;
}

async function codeFor(targetId, provider, cache, transaction) {
  if (!provider) return null;
  if (cache.has(provider.id)) return cache.get(provider.id);
  let code = await PartnerCode.findOne({ where: { partnerId: targetId, providerId: provider.id, status: "active" }, order: [["createdAt", "ASC"]], transaction });
  if (!code) {
    let value;
    do { value = randomNumericCode(6); } while (await PartnerCode.count({ where: { code: value }, transaction }));
    code = await PartnerCode.create({ partnerId: targetId, code: value, providerId: provider.id, label: provider.name, status: "active" }, { transaction });
  }
  cache.set(provider.id, code);
  return code;
}

/**
 * Passa clientes e aparelhos para outra conta (da mesma rede; entre redes, só o Superadmin) sem tocar na TV: o aparelho continua no mesmo DNS e com o
 * mesmo usuário. `macs` vazio = todos.
 */
export async function migrateClients(sourceId, { targetId, macs }, actor, scope, { legacy = false, dryRun = false } = {}) {
  if (sourceId === targetId) throw new AppError(422, "SAME_ACCOUNT", "Escolha outra conta de destino.");
  const result = await sequelize.transaction(async (transaction) => {
    await execute(`SELECT pg_advisory_xact_lock(hashtext('revenda-pro:clients'))`, {}, transaction);
    const source = legacy ? await partnerSourceOf(sourceId, scope, transaction) : await accountOf(sourceId, scope, { transaction, lock: transaction.LOCK.UPDATE });
    const target = await accountOf(targetId, scope, { transaction, lock: transaction.LOCK.UPDATE });
    // Entre redes diferentes só o Superadmin (scope indefinido) migra: um admin de rede nunca puxa clientes de outra rede.
    const crossNetwork = (source.ownerAdminId ?? null) !== (target.ownerAdminId ?? null);
    if (crossNetwork && scope !== undefined) throw new AppError(409, "OTHER_NETWORK", "O destino precisa ser da mesma rede. Só o Superadmin migra entre redes.");
    if (target.status !== "active") throw new AppError(409, "INVALID_STATE", "A conta de destino está bloqueada.");

    const wanted = macs?.length ? new Set(macs.map((m) => m.toUpperCase())) : null;
    const clients = await ResellerClient.findAll({ where: { partnerId: sourceId }, transaction, lock: transaction.LOCK.UPDATE });
    const live = await Activation.findAll({ where: { partnerId: sourceId, status: { [Op.ne]: "revoked" } }, transaction, lock: transaction.LOCK.UPDATE });
    const all = [...new Set([...clients.map((c) => c.mac.trim()), ...live.map((a) => a.mac)])].filter((m) => m && (!wanted || wanted.has(m.toUpperCase())));
    const busy = new Set((await select(`SELECT mac FROM reseller_clients WHERE partner_id=:targetId
      UNION SELECT mac FROM activations WHERE partner_id=:targetId AND status<>'revoked'`, { targetId }, transaction)).map((r) => String(r.mac).trim()));
    const moving = all.filter((m) => !busy.has(m));

    if (target.panelPlan === "trial") {
      const [used] = await select(`SELECT (SELECT count(*)::int FROM reseller_clients WHERE partner_id=:targetId) AS clients,
        (SELECT count(*)::int FROM activations WHERE partner_id=:targetId AND status<>'revoked') AS devices`, { targetId }, transaction);
      const set = new Set(moving);
      if (used.clients + clients.filter((c) => set.has(c.mac.trim())).length > target.deviceLimit ||
          used.devices + live.filter((a) => set.has(a.mac)).length > target.deviceLimit)
        throw new AppError(409, "TRIAL_CLIENT_LIMIT", `O destino está em teste e aceita até ${target.deviceLimit} ativações.`);
    }

    if (dryRun) {
      const set = new Set(moving);
      return { clients: clients.filter((c) => set.has(c.mac.trim())).length, devices: live.filter((a) => set.has(a.mac)).length, skipped: all.length - moving.length, crossNetwork, macs: [], dryRun: true };
    }
    const providers = new Map(), codes = new Map(), movingSet = new Set(moving);
    const sources = new Map((await PartnerProvider.findAll({ where: { partnerId: sourceId }, transaction })).map((p) => [p.id, p]));
    let devices = 0, moved = 0;
    for (const activation of live.filter((a) => movingSet.has(a.mac))) {
      const provider = await providerFor(targetId, sources.get(activation.providerId), providers, transaction);
      const code = await codeFor(targetId, provider, codes, transaction);
      await activation.update({ partnerId: targetId, providerId: provider?.id ?? null, partnerCodeId: code?.id ?? null }, { transaction });
      devices++;
    }
    for (const client of clients.filter((c) => movingSet.has(c.mac.trim()))) {
      await client.update({ partnerId: targetId }, { transaction });
      moved++;
    }
    const summary = { clients: moved, devices, skipped: all.length - moving.length, crossNetwork };
    await audit({ actor, action: legacy ? "revenda.partner.migrate" : "revenda.clients.migrate", entityType: "partner", entityId: sourceId, metadata: { targetId, ...summary, fromNetwork: source.ownerAdminId ?? null, toNetwork: target.ownerAdminId ?? null, macs: moving.slice(0, 500) }, transaction });
    return { ...summary, macs: moving };
  });
  invalidate([sourceId]);
  for (const mac of result.macs) { broadcastExpiryForClient(sourceId, mac); broadcastExpiryForClient(targetId, mac); }
  broadcastChange({ topic: "devices" });
  const { macs: _macs, ...summary } = result;
  return summary;
}

/* ---------- Parceiros (painel do parceiro) -> Revenda Pro ---------- */

/** Parceiro de origem: conta do painel do parceiro (sem plano de Revenda Pro), dentro do escopo do chamador. */
async function partnerSourceOf(id, scope, transaction) {
  const p = await Partner.findOne({ where: { id, panelPlan: null, kind: { [Op.in]: ["content", "both"] }, status: { [Op.ne]: "deleted" } }, transaction, lock: transaction?.LOCK.UPDATE });
  if (!p || !inScope(p, scope)) throw notFound("Parceiro");
  return p;
}

export async function listPartnerSources(scope) {
  const rows = await select(`SELECT p.id, p.name, p.contact_email AS email, p.status, p.owner_admin_id AS "networkId",
      (SELECT count(*)::int FROM reseller_clients c WHERE c.partner_id=p.id) AS clients,
      (SELECT count(*)::int FROM activations a WHERE a.partner_id=p.id AND a.status<>'revoked') AS devices,
      (SELECT count(*)::int FROM partner_codes k WHERE k.partner_id=p.id AND k.deleted_at IS NULL) AS codes,
      (SELECT count(*)::int FROM partner_providers v WHERE v.partner_id=p.id AND v.deleted_at IS NULL) AS providers
    FROM partners p WHERE p.panel_plan IS NULL AND p.kind IN ('content','both') AND p.status<>'deleted'
      ${scope === undefined ? "" : "AND p.owner_admin_id=:scope"}
    ORDER BY p.name LIMIT 1000`, { scope });
  return { data: rows };
}

/** Aparelhos/clientes do parceiro para escolher quais migrar (MAC, nome do cliente, DNS, situação). */
export async function listPartnerDevices(sourceId, { q, page = 1, pageSize = 50 }, scope) {
  await partnerSourceOf(sourceId, scope);
  const like = q ? `%${String(q).replace(/[%_\\]/g, "")}%` : null;
  const rows = await select(`SELECT a.id, trim(a.mac) AS mac, a.status, rc.name AS "clientName", pv.name AS "providerName"
    FROM activations a LEFT JOIN reseller_clients rc ON rc.partner_id=a.partner_id AND upper(trim(rc.mac))=upper(trim(a.mac))
      LEFT JOIN partner_providers pv ON pv.id=a.provider_id
    WHERE a.partner_id=:sourceId AND a.status<>'revoked' ${like ? "AND (a.mac ILIKE :like OR rc.name ILIKE :like)" : ""}
    ORDER BY a.activated_at DESC LIMIT :limit OFFSET :offset`, { sourceId, like, limit: pageSize, offset: (page - 1) * pageSize });
  const [{ total }] = await select(`SELECT count(*)::int AS total FROM activations a LEFT JOIN reseller_clients rc ON rc.partner_id=a.partner_id AND upper(trim(rc.mac))=upper(trim(a.mac))
    WHERE a.partner_id=:sourceId AND a.status<>'revoked' ${like ? "AND (a.mac ILIKE :like OR rc.name ILIKE :like)" : ""}`, { sourceId, like });
  return { data: rows, meta: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) } };
}

/* ---------- Revendas do painel antigo ---------- */

export async function listLegacy(scope) {
  const rows = await select(`SELECT p.id, p.name, p.contact_email AS email, p.distribution_role AS role, p.status, p.ends_at AS "endsAt",
      pa.name AS "parentName", p.owner_admin_id AS "networkId",
      (SELECT count(*)::int FROM reseller_clients c WHERE c.partner_id=p.id) AS clients,
      (SELECT count(*)::int FROM activations a WHERE a.partner_id=p.id AND a.status<>'revoked') AS devices,
      (SELECT COALESCE(sum(s.quantity),0)::int FROM license_stock s WHERE s.partner_id=p.id) AS stock
    FROM partners p LEFT JOIN partners pa ON pa.id=p.parent_partner_id
    WHERE p.panel_plan IS NULL AND p.kind='reseller' AND p.status<>'deleted'
      ${scope === undefined ? "" : "AND p.owner_admin_id=:scope"}
    ORDER BY p.name LIMIT 1000`, { scope });
  return { data: rows };
}

/**
 * Leva revendas antigas (e a rede abaixo delas) para o Revenda Pro. Mesmo e-mail e senha; clientes, aparelhos e códigos ficam.
 * months=0 mantém o vencimento atual.
 */
export async function importLegacy({ ids, months }, actor, scope) {
  const result = await sequelize.transaction(async (transaction) => {
    await execute(`SELECT pg_advisory_xact_lock(hashtext('revenda-pro:tree'))`, {}, transaction);
    const rows = await select(`WITH RECURSIVE tree AS (
        SELECT id, 0 AS depth FROM partners WHERE id IN (:ids)
        UNION SELECT p.id, t.depth+1 FROM partners p JOIN tree t ON p.parent_partner_id=t.id WHERE t.depth<50
      ) SELECT id, min(depth) AS depth FROM tree GROUP BY id ORDER BY min(depth)`, { ids }, transaction);
    const found = await Partner.findAll({ where: { id: rows.map((r) => r.id), panelPlan: null, kind: "reseller", status: { [Op.ne]: "deleted" } },
      transaction, lock: transaction.LOCK.UPDATE });
    if (ids.some((id) => !found.some((p) => p.id === id && inScope(p, scope)))) throw notFound("Revenda antiga");
    const list = found.filter((p) => inScope(p, scope));
    const converting = new Set(list.map((p) => p.id));
    const panelParents = new Set((await Partner.findAll({ where: { id: list.map((p) => p.parentPartnerId).filter(Boolean), panelPlan: ["trial", "paid"] },
      attributes: ["id"], transaction })).map((p) => p.id));
    const now = new Date();
    for (const p of list) {
      const settings = await getPanelSettings(p.ownerAdminId, transaction);
      const keepParent = p.parentPartnerId && (converting.has(p.parentPartnerId) || panelParents.has(p.parentPartnerId));
      const previous = { parentId: p.parentPartnerId, role: p.distributionRole, endsAt: p.endsAt, deviceLimit: p.deviceLimit,
        billingModel: p.billingModel, monthlyFeeCents: p.monthlyFeeCents, suspendPolicy: p.suspendPolicy };
      await p.update({
        panelPlan: "paid", panelGraceDays: settings.graceDays, deviceLimit: null, billingModel: "none", suspendPolicy: "manual",
        parentPartnerId: keepParent ? p.parentPartnerId : null,
        distributionRole: "master",
        ...(months > 0 ? { endsAt: addCalendarMonths(now, months) } : {}),
      }, { transaction });
      // Códigos "de venda" consumiriam estoque de licenças, que não existe no Revenda Pro.
      await PartnerCode.update({ licenseMonths: null }, { where: { partnerId: p.id }, transaction });
      await audit({ actor, action: "revenda.legacy.import", entityType: "partner", entityId: p.id, metadata: { months, previous }, transaction });
    }
    return { imported: list.length, ids: list.map((p) => p.id) };
  }).catch((e) => {
    if (e instanceof UniqueConstraintError) throw new AppError(409, "CONFLICT", "Não foi possível migrar: há cadastros em conflito.");
    throw e;
  });
  invalidate(result.ids);
  return { imported: result.imported };
}

/* ---------- Balanço financeiro ---------- */

/** `networkId` = rede analisada; datas "YYYY-MM-DD" no fuso do Brasil. */
export async function finance(networkId, { from, to }) {
  const owner = networkId === DELTATV_NETWORK ? null : networkId;
  const params = { networkId, owner, from, to };
  const period = (column) => `(${column} AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN :from AND :to`;
  // Vendas = pedidos da rede + (na rede DeltaTV) o Pix da plataforma das contas do Revenda Pro.
  const sales = `
    SELECT o.paid_at AS at, o.partner_id, CASE WHEN o.kind IN ('monthly','panel_extra') THEN 0 ELSE o.credits END AS credits, o.amount_cents, o.method, o.kind FROM revenda_pro_orders o
      WHERE o.status='paid' AND o.network_id=:networkId AND o.seller_partner_id IS NULL
    ${owner ? "" : `UNION ALL SELECT c.paid_at, c.partner_id, CASE WHEN c.purpose IN ('panel','extra') THEN 0 ELSE c.quantity END, c.amount_cents, 'platform',
        CASE c.purpose WHEN 'panel' THEN 'monthly' WHEN 'extra' THEN 'panel_extra' ELSE 'credits' END FROM pix_charges c
      JOIN partners p ON p.id=c.partner_id AND p.panel_plan IS NOT NULL AND p.owner_admin_id IS NULL
      WHERE c.status='paid' AND c.purpose IN ('credit','panel','extra')`}`;
  const mine = `p.panel_plan IS NOT NULL AND p.status<>'deleted' AND p.owner_admin_id IS NOT DISTINCT FROM :owner`;
  const [statement, months, [open], [ledger], [now]] = await Promise.all([
    select(`SELECT s.at, p.name AS account, s.credits, s.amount_cents::bigint AS "amountCents", s.method, s.kind FROM (${sales}) s
      JOIN partners p ON p.id=s.partner_id WHERE ${period("s.at")} ORDER BY s.at DESC LIMIT 2000`, params),
    select(`SELECT to_char(date_trunc('month', s.at AT TIME ZONE 'America/Sao_Paulo'),'YYYY-MM') AS month,
        sum(s.amount_cents)::bigint AS "amountCents", sum(s.credits)::int AS credits FROM (${sales}) s
      WHERE s.at > now() - interval '12 months' GROUP BY 1 ORDER BY 1 DESC`, params),
    select(`SELECT count(*)::int AS count, COALESCE(sum(amount_cents),0)::bigint AS cents,
        count(*) FILTER (WHERE status='claimed')::int AS claimed
      FROM revenda_pro_orders WHERE network_id=:networkId AND seller_partner_id IS NULL AND status IN ('pending','claimed') AND (expires_at IS NULL OR expires_at>now())`, params),
    select(`SELECT COALESCE(sum(-l.delta) FILTER (WHERE l.kind='panel_renewal'),0)::int AS used,
        COALESCE(sum(l.delta) FILTER (WHERE l.kind='adjust' AND l.delta>0),0)::int AS added,
        COALESCE(sum(-l.delta) FILTER (WHERE l.kind='adjust' AND l.delta<0),0)::int AS removed
      FROM credit_ledger l JOIN partners p ON p.id=l.partner_id AND p.panel_plan IS NOT NULL AND p.owner_admin_id IS NOT DISTINCT FROM :owner
      WHERE ${period("l.created_at")}`, params),
    select(`SELECT
        count(*)::int AS accounts,
        count(*) FILTER (WHERE p.distribution_role='master')::int AS masters,
        count(*) FILTER (WHERE p.status<>'active')::int AS blocked,
        count(*) FILTER (WHERE p.status='active' AND p.panel_plan='trial' AND p.ends_at>now())::int AS trial,
        count(*) FILTER (WHERE p.status='active' AND p.panel_plan='paid' AND p.ends_at>now())::int AS active,
        count(*) FILTER (WHERE p.status='active' AND p.ends_at<=now())::int AS expired,
        COALESCE(sum((SELECT count(*) FROM reseller_clients c WHERE c.partner_id=p.id)),0)::int AS clients,
        COALESCE(sum((SELECT count(*) FROM activations a WHERE a.partner_id=p.id AND a.status<>'revoked')),0)::int AS devices,
        COALESCE(sum((SELECT sum(c.price_cents) FROM reseller_clients c WHERE c.partner_id=p.id AND (c.group_id IS NULL OR c.group_id=c.id))),0)::bigint AS "clientsMonthlyCents",
        COALESCE(sum(w.balance),0)::int AS "creditsInWallets"
      FROM partners p LEFT JOIN credit_wallets w ON w.partner_id=p.id WHERE ${mine}`, params),
  ]);
  const total = statement.reduce((sum, r) => sum + Number(r.amountCents), 0);
  return {
    from, to,
    sales: { count: statement.length, amountCents: total, credits: statement.reduce((sum, r) => sum + Number(r.credits), 0) },
    open: { count: open.count, claimed: open.claimed, amountCents: Number(open.cents) },
    credits: ledger,
    network: { ...now, clientsMonthlyCents: Number(now.clientsMonthlyCents) },
    months: months.map((m) => ({ ...m, amountCents: Number(m.amountCents) })),
    statement: statement.map((r) => ({ ...r, amountCents: Number(r.amountCents) })),
  };
}

/** Redes existentes, para o Superadmin escolher qual analisar ou para onde mover contas. */
export async function networks() {
  const rows = await select(`SELECT u.id, u.name, count(p.id)::int AS accounts FROM admin_users u
    LEFT JOIN partners p ON p.owner_admin_id=u.id AND p.panel_plan IS NOT NULL AND p.status<>'deleted'
    WHERE u.role='admin' AND u.deleted_at IS NULL GROUP BY u.id, u.name ORDER BY u.name`);
  return { data: [{ id: DELTATV_NETWORK, name: "DeltaTV" }, ...rows] };
}
