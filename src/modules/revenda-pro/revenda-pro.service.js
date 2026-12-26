import { effectiveBrand } from "./brand.service.js";
import crypto from "node:crypto";
import { env } from "../../config/env.js";
import { Op, QueryTypes, UniqueConstraintError } from "sequelize";
import { sequelize, Partner, AdminUser } from "../../db/models/index.js";
import { alertLater, credits as nCredits, day, money, months as nMonths } from "../notifications/alerts.service.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { hashPassword } from "../../shared/crypto.js";
import { paged } from "../../shared/pagination.js";
import { creditMove, creditBalanceOf } from "../credits/credit-ledger.js";
import { clearMirrorAuth } from "../mirror/mirror.cache.js";
import { clearContractAccessCache } from "../access/access.service.js";
import { enforceLimit } from "../admin-workspaces/permissions.js";
import { lockNetworkOwner } from "../admin-workspaces/account-provisioning.js";
import { accessEndsAt, panelState, canInvite, canManageNetwork, renewalEnd, addCalendarMonths, canBuyCredits, feeFor, isTopAccount, isHouse } from "./panel.policy.js";
import { getPanelSettings } from "./settings.service.js";
import { assertBelowMax, creditPrices, saveNetworkPrice } from "./credit-price.service.js";
import { iconsOf, monthOf, networksOf, pageOf } from "./network-stats.service.js";
import { appRenewAddon, appRenewStatusFor } from "../whatsapp/app-renew.service.js";
import { receiverContact, networkIdOf } from "./network.service.js";

/**
 * Painel de Revenda. A conta é um `partners` do tipo reseller com `panel_plan` preenchido; a hierarquia usa
 * parent_partner_id e distribution_role. Cada conta paga o próprio painel: o vencimento de um Master NÃO derruba
 * as revendas abaixo dele (elas têm o seu próprio vencimento).
 */
const select = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
const execute = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.RAW });
const invalidateAccess = () => { clearMirrorAuth(); clearContractAccessCache(); };

export async function loadPanelAccount(partnerId, options = {}) {
  const partner = await Partner.findByPk(partnerId, options);
  if (!partner || !partner.panelPlan || partner.status === "deleted") throw notFound("Revenda");
  return partner;
}

const assertMaster = (partner) => {
  if (partner.distributionRole !== "master") throw new AppError(403, "MASTER_REQUIRED", "A criação de revendas está bloqueada nesta conta. Abra um chamado no Suporte.");
};
/** Convidar e cadastrar em teste: grátis, vale também para quem está em teste. */
export const assertInviter = (partner) => {
  assertMaster(partner);
  if (!canInvite(partner)) throw new AppError(403, "PANEL_DISABLED", "Seu painel está desativado. Renove para continuar.");
};
/** Renovar e repassar: precisa do painel pago (e de créditos). */
export const assertManager = (partner) => {
  assertMaster(partner);
  if (partner.panelPlan === "trial") throw new AppError(403, "TRIAL_NOT_ALLOWED", "Convidar é grátis, mas para renovar uma revenda você precisa pagar o seu painel e comprar créditos. Veja em Créditos.");
  if (!canManageNetwork(partner)) throw new AppError(403, "PANEL_DISABLED", "Seu painel está desativado. Renove para continuar.");
};

/** Nome do degrau na escada: Revenda Master (topo) > Revenda > Sub-revenda (e assim por diante). */
async function levelOf(p) {
  if (!p.parentPartnerId) return 0;
  const parent = await Partner.findByPk(p.parentPartnerId, { attributes: ["parentPartnerId"] });
  return parent?.parentPartnerId ? 2 : 1;
}

async function accountView(p) {
  const [usage] = await select(`SELECT
      (SELECT count(*)::int FROM activations WHERE partner_id=:id AND status<>'revoked') AS devices,
      (SELECT count(*)::int FROM reseller_clients WHERE partner_id=:id) AS clients`, { id: p.id });
  const state = panelState(p);
  return {
    id: p.id, name: p.name, email: p.contactEmail, phone: p.contactPhone, role: p.distributionRole, status: p.status,
    plan: p.panelPlan, state, endsAt: p.endsAt, accessEndsAt: accessEndsAt(p),
    daysLeft: Math.max(0, Math.ceil((new Date(p.endsAt) - Date.now()) / 86_400_000)),
    customPriceCents: p.panelPriceCents ?? null, customFeeCents: p.panelFeeCents ?? null, customPriceTiers: p.panelPriceTiers ?? null, isTop: isTopAccount(p), houseAccount: isHouse(p), level: await levelOf(p),
    clientLimit: p.panelPlan === "trial" ? p.deviceLimit : null, clients: usage.clients, devices: usage.devices,
  };
}

export async function overview(partnerId) {
  const p = await loadPanelAccount(partnerId);
  const [view, settings, credits, parent, contact] = await Promise.all([
    accountView(p), getPanelSettings(p.ownerAdminId), creditBalanceOf(p.id),
    p.parentPartnerId ? Partner.findByPk(p.parentPartnerId, { attributes: ["name", "contactPhone"] }) : null,
    (async () => (p.parentPartnerId && await receiverContact(p.parentPartnerId)) || receiverContact(networkIdOf(p.ownerAdminId)))(),
  ]);
  const appRenew = await appRenewAddon(p);
  const { buy, selling } = await creditPrices(p, settings);
  const appRenewNetwork = await appRenewStatusFor(p.id);
  return {
    ...view, credits, priceCents: buy.base, priceTiers: canBuyCredits(p) ? buy.tiers : [], selling,
    networkPrice: { canPrice: p.panelCanPrice ?? null, rule: p.panelPriceRule ?? null },
    // Master principal com renovação pelo app: a mensalidade inclui o valor por conta da árvore.
    monthlyFeeCents: isHouse(p) ? 0 : feeFor(p, settings) + appRenew.addonCents,
    brand: await effectiveBrand(p.id).catch(() => null),
    appRenew: { enabled: appRenewNetwork.enabled, ...(appRenew.addonCents ? { accounts: appRenew.accounts, feeCents: appRenew.feeCents, addonCents: appRenew.addonCents, baseFeeCents: feeFor(p, settings) } : {}) }, houseAccount: isHouse(p), minCredits: settings.minCredits, graceDays: p.panelPlan === "paid" ? p.panelGraceDays : 0,
    supportContact: contact || settings.supportContact, parent: parent ? { name: parent.name, phone: parent.contactPhone } : null,
    canCreateResellers: canInvite(p), canRenewResellers: canManageNetwork(p), canBuyCredits: canBuyCredits(p), canRenewSelf: true,
  };
}

export async function listChildren(parentId, { page, pageSize }) {
  const { rows, count } = await Partner.findAndCountAll({
    where: { parentPartnerId: parentId, panelPlan: ["trial", "paid"] },
    order: [["endsAt", "ASC"], ["id", "ASC"]], limit: pageSize, offset: (page - 1) * pageSize,
  });
  return paged(await Promise.all(rows.map(accountView)), count, { page, pageSize });
}

export async function listAccounts({ ownerAdminId, page, pageSize, ...filters }) {
  const { ids, total } = await pageOf({ owner: ownerAdminId, page, pageSize, ...filters });
  const byId = new Map((await Partner.findAll({ where: { id: ids } })).map((p) => [p.id, p]));
  const rows = ids.map((id) => byId.get(id)).filter(Boolean);
  const parents = new Map((await Partner.findAll({ where: { id: rows.map((p) => p.parentPartnerId).filter(Boolean) }, attributes: ["id", "name"] })).map((p) => [p.id, p.name]));
  const owners = [...new Set(rows.map((p) => p.ownerAdminId).filter(Boolean))];
  const names = new Map((owners.length ? await AdminUser.findAll({ where: { id: owners }, attributes: ["id", "name", "email"] }) : []).map((u) => [u.id, u.name || u.email]));
  const settings = new Map(await Promise.all([...new Set(rows.map((p) => p.ownerAdminId))].map(async (owner) => [owner, await getPanelSettings(owner)])));
  const [networks, months, icons] = await Promise.all([networksOf(ids), monthOf(ids), iconsOf(rows)]);
  const result = paged(await Promise.all(rows.map(async (p) => {
    const { buy, selling } = await creditPrices(p, settings.get(p.ownerAdminId));
    return { ...(await accountView(p)), credits: await creditBalanceOf(p.id), parentName: parents.get(p.parentPartnerId) ?? null,
      networkName: names.get(p.ownerAdminId ?? null) ?? "DeltaTV", createdAt: p.createdAt, network: networks.get(p.id), month: months.get(p.id), icon: icons.get(p.id),
      priceCents: canBuyCredits(p) && !isHouse(p) ? buy.base : null, sellCents: selling?.sellCents ?? null };
  })), total, { page, pageSize });
  return { ...result, meta: { ...result.meta, panelUrl: env.revendaProUrl } };
}

/** Cria a conta + login dentro da transação do chamador. months=0: teste grátis. */
async function insertAccount({ name, email, passwordHash, phone, role, months, parentId, ownerAdminId }, settings, transaction) {
  const taken = await select(`SELECT 1 FROM admin_users WHERE lower(email)=:email LIMIT 1`, { email }, transaction);
  if (taken.length) throw new AppError(409, "EMAIL_IN_USE", "Já existe uma conta com este e-mail.");
  const now = new Date();
  const trial = months === 0;
  const slug = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/g, "");
  const partner = await Partner.create({
    name, slug: `${slug || "revenda"}-${crypto.randomBytes(3).toString("hex")}`, kind: "reseller",
    distributionRole: role, parentPartnerId: parentId, ownerAdminId, status: "active",
    startsAt: now, endsAt: trial ? new Date(now.getTime() + settings.trialDays * 86_400_000) : addCalendarMonths(now, months),
    panelPlan: trial ? "trial" : "paid", panelGraceDays: trial ? 0 : settings.graceDays,
    deviceLimit: trial ? settings.trialClientLimit : null,
    billingModel: "none", monthlyFeeCents: 0, suspendPolicy: "manual",
    contactName: name, contactEmail: email, contactPhone: phone ?? null,
  }, { transaction });
  await AdminUser.create({ name, email, passwordHash, role: "partner", partnerId: partner.id }, { transaction });
  return partner;
}

const emailRace = (e) => {
  if (e instanceof UniqueConstraintError) throw new AppError(409, "EMAIL_IN_USE", "Já existe uma conta com este e-mail.");
  throw e;
};

/** Primeiro Master de uma rede, criado pelo Superadmin ou por um Admin de rede (ownerAdminId). Não gasta crédito. */
export async function createMaster({ name, email, password, phone, months }, actor, { ownerAdminId = null, limits = {} } = {}) {
  const passwordHash = await hashPassword(password);
  const partner = await sequelize.transaction(async (transaction) => {
    const settings = await getPanelSettings(ownerAdminId, transaction);
    if (ownerAdminId) {
      await lockNetworkOwner(ownerAdminId, transaction);
      const used = (await select(`SELECT count(*)::int AS n FROM partners WHERE owner_admin_id=:owner AND kind IN ('reseller','both') AND status<>'deleted'`,
        { owner: ownerAdminId }, transaction))[0].n;
      enforceLimit(limits.maxResellers, used, "RESELLER_QUOTA_EXCEEDED");
    }
    const created = await insertAccount({ name, email: email.toLowerCase(), passwordHash, phone, role: "master", months, parentId: null, ownerAdminId }, settings, transaction);
    await audit({ actor, action: "revenda.master.create", entityType: "partner", entityId: created.id,
      metadata: { email: created.contactEmail, months, ownerAdminId }, transaction });
    return created;
  }).catch(emailRace);
  return accountView(partner);
}

/**
 * Toda revenda monta a própria rede, sem limite de níveis, inclusive em teste: a nova conta em teste é grátis.
 * Já nascer paga (months > 0) gasta 1 crédito por mês e exige o painel de quem cria pago.
 */
export async function createChild(parentId, { name, email, password, phone, months }, actor) {
  const passwordHash = await hashPassword(password);
  const partner = await sequelize.transaction(async (transaction) => {
    const parent = await loadPanelAccount(parentId, { transaction, lock: transaction.LOCK.UPDATE });
    if (months > 0) assertManager(parent); else assertInviter(parent);
    const settings = await getPanelSettings(parent.ownerAdminId, transaction);
    const created = await insertAccount({ name, email: email.toLowerCase(), passwordHash, phone, role: "master", months, parentId, ownerAdminId: parent.ownerAdminId }, settings, transaction);
    if (months > 0) {
      if (!isHouse(parent)) await creditMove(transaction, { partnerId: parentId, delta: -months, kind: "panel_renewal", months, quantity: 1,
        note: `Criação do painel de ${created.name} (${months} ${months === 1 ? "mês" : "meses"})`, actor });
      await execute(`INSERT INTO reseller_panel_renewals(parent_partner_id,child_partner_id,months,ends_at,idempotency_key,actor_user_id)
        VALUES(:parent,:child,:months,:endsAt,gen_random_uuid(),:actor)`,
      { parent: parentId, child: created.id, months, endsAt: created.endsAt, actor: actor?.id ?? null }, transaction);
    }
    await audit({ actor, action: "revenda.child.create", entityType: "partner", entityId: created.id, metadata: { parentId, months }, transaction });
    return created;
  }).catch(emailRace);
  return accountView(partner);
}

const applyRenewal = (partner, months, settings, transaction) => partner.update({
  endsAt: renewalEnd(partner, months), panelPlan: "paid", panelGraceDays: settings.graceDays, deviceLimit: null,
}, { transaction });

const assertRenewable = (partner) => {
  if (["blocked", "cancelled", "deleted"].includes(partner.status)) throw new AppError(409, "INVALID_STATE", "Este painel está bloqueado ou cancelado.");
};

/**
 * Renova o painel de uma revenda DIRETA gastando os créditos de `payerId` (1 crédito = 1 mês). Ninguém renova o próprio
 * painel com créditos: cada painel é pago a quem está logo acima (ou à mensalidade, no topo).
 */
export async function renewPanel(payerId, { targetId, months, idempotencyKey }, actor) {
  const result = await sequelize.transaction(async (transaction) => {
    await execute(`SELECT pg_advisory_xact_lock(hashtext(:key))`, { key: `panel-renewal:${payerId}:${idempotencyKey}` }, transaction);
    const prev = (await select(`SELECT child_partner_id,months,ends_at FROM reseller_panel_renewals WHERE parent_partner_id=:parent AND idempotency_key=:key`,
      { parent: payerId, key: idempotencyKey }, transaction))[0];
    if (prev) {
      if (prev.child_partner_id !== targetId || Number(prev.months) !== months) throw new AppError(409, "IDEMPOTENCY_MISMATCH", "Esta operação já foi utilizada com outros dados.");
      return { id: targetId, months, endsAt: prev.ends_at, credits: await creditBalanceOf(payerId, transaction), replayed: true };
    }
    const locked = await Partner.findAll({ where: { id: [...new Set([payerId, targetId])].sort() }, order: [["id", "ASC"]], transaction, lock: transaction.LOCK.UPDATE });
    const payer = locked.find((p) => p.id === payerId), target = locked.find((p) => p.id === targetId);
    if (!payer?.panelPlan) throw notFound("Revenda");
    if (targetId === payerId) {
      // Crédito é só para renovar as revendas de baixo. O painel de cada um é pago a quem está logo acima.
      throw new AppError(403, isTopAccount(payer) ? "MONTHLY_REQUIRED" : "SELF_RENEW_BY_UPLINE",
        isTopAccount(payer) ? "O seu painel é renovado pela mensalidade, não por créditos."
          : "Os créditos servem para renovar as revendas abaixo de você. O seu painel é pago a quem está acima, em Créditos > Pagar meu painel.");
    } else {
      assertManager(payer);
      if (!target?.panelPlan || target.parentPartnerId !== payerId) throw notFound("Revenda da sua rede");
    }
    assertRenewable(payer);
    assertRenewable(target);
    // Conta própria renova de graça (não gasta crédito).
    const credits = isHouse(payer) ? await creditBalanceOf(payerId, transaction) : await creditMove(transaction, { partnerId: payerId, delta: -months, kind: "panel_renewal", months, quantity: 1,
      note: `Renovação do painel de ${target.name} (${months} ${months === 1 ? "mês" : "meses"})`, actor });
    await applyRenewal(target, months, await getPanelSettings(target.ownerAdminId, transaction), transaction);
    await execute(`INSERT INTO reseller_panel_renewals(parent_partner_id,child_partner_id,months,ends_at,idempotency_key,actor_user_id)
      VALUES(:parent,:child,:months,:endsAt,:key,:actor)`,
    { parent: payerId, child: targetId, months, endsAt: target.endsAt, key: idempotencyKey, actor: actor?.id ?? null }, transaction);
    await audit({ actor, action: "revenda.panel.renew", entityType: "partner", entityId: targetId, metadata: { payerId, months, endsAt: target.endsAt }, transaction });
    return { id: targetId, months, endsAt: target.endsAt, credits, replayed: false, payerName: payer.name };
  });
  invalidateAccess(); // os clientes voltam na hora
  if (!result.replayed) alertLater(targetId, { kind: "renewal", severity: "success", link: "#/painel", key: `renew:${payerId}:${idempotencyKey}`,
    title: "Seu painel foi renovado", message: `${result.payerName} renovou o seu painel por ${nMonths(months)}. Novo vencimento: ${day(result.endsAt)}.` });
  delete result.payerName;
  return result;
}

/** Concessão do Superadmin (pagamento recebido fora do sistema ou cortesia): não gasta crédito de ninguém. */
export async function grantMonths(targetId, months, actor) {
  const partner = await sequelize.transaction(async (transaction) => {
    const target = await loadPanelAccount(targetId, { transaction, lock: transaction.LOCK.UPDATE });
    assertRenewable(target);
    await applyRenewal(target, months, await getPanelSettings(target.ownerAdminId, transaction), transaction);
    await audit({ actor, action: "revenda.panel.grant", entityType: "partner", entityId: targetId, metadata: { months, endsAt: target.endsAt }, transaction });
    return target;
  });
  invalidateAccess();
  alertLater(targetId, { kind: "renewal", severity: "success", link: "#/painel",
    title: "Seu painel foi renovado", message: `A DeltaTV renovou o seu painel por ${nMonths(months)}. Novo vencimento: ${day(partner.endsAt)}.` });
  return accountView(partner);
}

/** "Repassar créditos": do Master para um Master diretamente abaixo dele (quem tem rede para renovar). */
export async function transferCredits(fromId, { toId, quantity, idempotencyKey }, actor) {
  const result = await transferCreditsTx(fromId, { toId, quantity, idempotencyKey }, actor);
  if (!result.replayed) {
    const from = await Partner.findByPk(fromId, { attributes: ["name"] });
    alertLater(toId, { kind: "credits", severity: "success", link: "#/creditos", key: `transfer:${fromId}:${idempotencyKey}`,
      title: `Você recebeu ${nCredits(quantity)}`, message: `${from?.name || "A revenda acima"} repassou ${nCredits(quantity)} para você. Use para criar e renovar as revendas da sua rede.` });
  }
  return result;
}
function transferCreditsTx(fromId, { toId, quantity, idempotencyKey }, actor) {
  return sequelize.transaction(async (transaction) => {
    await execute(`SELECT pg_advisory_xact_lock(hashtext(:key))`, { key: `credit-transfer:${fromId}:${idempotencyKey}` }, transaction);
    const prev = (await select(`SELECT to_partner_id,quantity FROM revenda_credit_transfers WHERE from_partner_id=:from AND idempotency_key=:key`,
      { from: fromId, key: idempotencyKey }, transaction))[0];
    if (prev) {
      if (prev.to_partner_id !== toId || Number(prev.quantity) !== quantity) throw new AppError(409, "IDEMPOTENCY_MISMATCH", "Esta operação já foi utilizada com outros dados.");
      return { toId, quantity, credits: await creditBalanceOf(fromId, transaction), replayed: true };
    }
    const locked = await Partner.findAll({ where: { id: [fromId, toId].sort() }, order: [["id", "ASC"]], transaction, lock: transaction.LOCK.UPDATE });
    const from = locked.find((p) => p.id === fromId), to = locked.find((p) => p.id === toId);
    if (!from?.panelPlan) throw notFound("Revenda");
    assertManager(from);
    if (!to?.panelPlan || to.parentPartnerId !== fromId) throw notFound("Revenda da sua rede");
    if (to.distributionRole !== "master" || to.panelPlan === "trial") throw new AppError(409, "TARGET_NOT_MASTER", "Esta revenda ainda não recebe créditos (em teste ou com a criação de revendas bloqueada).");
    assertRenewable(to);
    // A compra mínima vale para a rede toda: o repasse (venda por fora) não pode entregar menos que ela.
    const { minCredits } = await getPanelSettings(from.ownerAdminId, transaction);
    if (quantity < minCredits) throw new AppError(422, "MIN_CREDITS", `O mínimo por repasse é de ${minCredits} créditos.`);
    const credits = isHouse(from) ? await creditBalanceOf(fromId, transaction) : await creditMove(transaction, { partnerId: fromId, delta: -quantity, kind: "transfer_out", quantity, note: `Repasse para ${to.name}`, actor });
    await creditMove(transaction, { partnerId: toId, delta: quantity, kind: "transfer_in", quantity, note: `Repasse de ${from.name}`, actor });
    await execute(`INSERT INTO revenda_credit_transfers(from_partner_id,to_partner_id,quantity,idempotency_key,actor_user_id)
      VALUES(:from,:to,:quantity,:key,:actor)`, { from: fromId, to: toId, quantity, key: idempotencyKey, actor: actor?.id ?? null }, transaction);
    await audit({ actor, action: "revenda.credits.transfer", entityType: "partner", entityId: toId, metadata: { fromId, quantity }, transaction });
    return { toId, quantity, credits, replayed: false };
  });
}

/** Superadmin combina valor do crédito e/ou mensalidade com uma conta; null volta ao padrão. Pedidos já gerados mantêm o valor. */
export async function setAccountPrice(id, { priceCents, feeCents, priceTiers }, actor, scope) {
  await sequelize.transaction(async (transaction) => {
    const p = await loadPanelAccount(id, { transaction, lock: transaction.LOCK.UPDATE });
    if (scope !== undefined && p.ownerAdminId !== scope) throw notFound("Revenda");
    const patch = { ...(priceCents === undefined ? {} : { panelPriceCents: priceCents }), ...(feeCents === undefined ? {} : { panelFeeCents: feeCents }),
      ...(priceTiers === undefined ? {} : { panelPriceTiers: priceTiers?.length ? priceTiers : null }) };
    const previous = { priceCents: p.panelPriceCents ?? null, feeCents: p.panelFeeCents ?? null, priceTiers: p.panelPriceTiers ?? null };
    await p.update(patch, { transaction });
    if (priceCents != null || priceTiers?.length) await assertBelowMax(p, transaction);
    await audit({ actor, action: "revenda.account.price", entityType: "partner", entityId: id, metadata: { previous, priceCents, feeCents, priceTiers }, transaction });
  });
  return overview(id);
}

/** Administração: quem pode mudar o próprio lucro por crédito e, no topo, a regra de degraus da árvore inteira. */
export async function setNetworkPrice(id, input, actor, scope) {
  await sequelize.transaction(async (transaction) => {
    const p = await loadPanelAccount(id, { transaction, lock: transaction.LOCK.UPDATE });
    if (scope !== undefined && p.ownerAdminId !== scope) throw notFound("Revenda");
    await saveNetworkPrice(p, input, actor, transaction);
  });
  return overview(id);
}


/** Superadmin marca (ou desmarca) uma conta do topo como "minha conta": painel sempre ativo, sem mensalidade nem créditos,
 *  e a rede dela paga pelos meios de pagamento da DeltaTV. */
export async function setHouseAccount(id, enabled, actor, scope) {
  const out = await sequelize.transaction(async (transaction) => {
    const p = await loadPanelAccount(id, { transaction, lock: transaction.LOCK.UPDATE });
    if (scope !== undefined && p.ownerAdminId !== scope) throw notFound("Revenda"); // admin de rede só marca contas da própria rede
    if (p.parentPartnerId) throw new AppError(422, "HOUSE_TOP_ONLY", "Só uma conta do topo da rede (sem revenda acima) pode ser sua conta própria.");
    if (p.distributionRole !== "master") throw new AppError(422, "MASTER_REQUIRED", "A conta própria precisa ser Master.");
    if (Boolean(p.revendaHouse) === Boolean(enabled)) return p;
    const now = new Date();
    if (enabled) {
      const open = (await select(`SELECT count(*)::int AS n FROM revenda_pro_orders WHERE partner_id=:id AND status IN ('pending','claimed')`, { id }, transaction))[0].n;
      if (open) throw new AppError(409, "OPEN_ORDERS", "Esta conta tem pedidos de pagamento em aberto. Conclua ou cancele antes de marcar como sua.");
      await p.update({ revendaHouse: true, panelPlan: "paid", endsAt: addCalendarMonths(now, 1200), deviceLimit: null }, { transaction });
    } else {
      // Volta a pagar: ganha 30 dias para acertar a mensalidade.
      await p.update({ revendaHouse: false, endsAt: new Date(now.getTime() + 30 * 86_400_000) }, { transaction });
    }
    await audit({ actor, action: "revenda.account.house", entityType: "partner", entityId: id, metadata: { enabled: Boolean(enabled) }, transaction });
    return p;
  });
  invalidateAccess();
  return accountView(out);
}
