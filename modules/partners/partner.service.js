import { markPartnerConfigured } from "./partner-onboarding.service.js";
import { findAvatarOwners, avatarVersion } from "./partner-avatar.service.js";
import { isPartnerConnected } from "../../realtime/socket.js";
import { Op, UniqueConstraintError } from "sequelize";
import { sequelize, Partner, PartnerCode, PartnerProvider, CodeServerPool, Activation, Invoice, AdminUser, ContentPartnerTerms, PartnerServicePlan, ServicePlanCatalog } from "../../db/models/index.js";
import { clearContractAccessCache } from "../access/access.service.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { hashPassword } from "../../shared/crypto.js";
import { normalizeShortCode, shortCodeProblem, randomNumericCode } from "./short-code.js";
import { pageOf, paged } from "../../shared/pagination.js";
import { effectivePartnerStatus } from "../access/access.policy.js";
import { partnerStatusWhere } from "./partner-status.query.js";
import { normalizeTiers } from "../billing/billing.calc.js";
import { clearMirrorAuth } from "../mirror/mirror.cache.js";
import { defaultTier } from "../service-plans/plan.rules.js";
import { invalidatePlan } from "../service-plans/plan.service.js";
import { invalidateServerPools } from "../provider-monitor/code-pool.service.js";
import { clearResolutionCache } from "../provider-monitor/resolve.service.js";
import { STOCK_KINDS, balancesOf, quantityOf } from "../stock/stock-ledger.js";

export const AUTO_SUSPEND_REASON = "Suspensão automática por inadimplência";
const DEVICE_COUNT = `(SELECT count(*) FROM activations a WHERE a.partner_id = "Partner".id AND a.status <> 'revoked')`;
const PORTAL_ACTIVITY = `(SELECT max(u.last_activity_at) FROM admin_users u WHERE u.partner_id = "Partner".id AND u.role = 'partner' AND u.status = 'active')`;
const withPresence = (partner) => {
  const activity = partner.lastPortalActivityAt ?? null;
  return { ...partner, lastPortalActivityAt: activity, online: isPartnerConnected(partner.id) };
};
const CODE_ACTIVATIONS = `(SELECT count(*) FROM activations a WHERE a.partner_code_id = "PartnerCode".id AND a.status <> 'revoked')`;

const codeOut = (c, stock = null) => {
  const j = c.toJSON();
  j.activationCount = Number(j.activationCount ?? 0);
  // Quantas licenças da duração deste código ainda existem no estoque do dono (null = código sem licença).
  j.stockAvailable = j.licenseMonths && stock ? stock.get(j.licenseMonths) ?? 0 : j.licenseMonths ? 0 : null;
  return j;
};
const stockMap = async (partnerId) => new Map((await balancesOf(partnerId)).map((b) => [b.months, b.quantity]));
const findCodes = (partnerId) => PartnerCode.findAll({
  where: { partnerId, deletedAt: null }, attributes: { include: [[sequelize.literal(CODE_ACTIVATIONS), "activationCount"]] }, order: [["createdAt", "DESC"]],
  include: [{ model: PartnerProvider, as: "provider", attributes: ["id", "name", "baseUrl", "status"], required: false }],
});

const out = (p) => {
  const j = p.toJSON();
  j.effectiveStatus = effectivePartnerStatus(p);
  j.deviceCount = Number(j.deviceCount ?? 0);
  return withPresence(j);
};

export async function listPartners({ q, status, kind, page, pageSize }) {
  const where = partnerStatusWhere(status);
  where.panelPlan = null; // contas do Revenda Pro têm tela própria
  if (kind === "content" || kind === "reseller") where.kind = { [Op.in]: [kind, "both"] };
  if (q) where[Op.or] = ["name", "slug", "contactName", "contactEmail"].map((field) => ({ [field]: { [Op.iLike]: `%${q}%` } }));
  const { rows, count } = await Partner.findAndCountAll({
    where, attributes: { include: [[sequelize.literal(DEVICE_COUNT), "deviceCount"], [sequelize.literal(PORTAL_ACTIVITY), "lastPortalActivityAt"]] },
    order: [["name", "ASC"]], ...pageOf({ page, pageSize }),
  });
  const owners = await findAvatarOwners(rows.map(row => ({ id: row.id, contactEmail: row.contactEmail })));
  return paged(rows.map(row => ({ ...out(row), avatarVersion: avatarVersion(owners.get(row.id)) })), count, { page, pageSize });
}

export async function getPartner(id) {
  const p = await Partner.findByPk(id, { attributes: { include: [[sequelize.literal(DEVICE_COUNT), "deviceCount"], [sequelize.literal(PORTAL_ACTIVITY), "lastPortalActivityAt"]] } });
  if (!p) throw notFound("Parceiro");
  const [codes, stock, invoices, providers] = await Promise.all([
    findCodes(id),
    p.kind === 'content' ? Promise.resolve(new Map()) : stockMap(id),
    Invoice.findAll({ where: { partnerId: id }, order: [["competence", "DESC"]], limit: 24 }),
    PartnerProvider.findAll({ where: { partnerId: id, deletedAt: null }, order: [["priority", "ASC"], ["createdAt", "ASC"]] }),
  ]);
  return { ...out(p), codes: codes.map((c) => codeOut(c, stock)), invoices, providers };
}

function checkCommercial(input) {
  if (input.billingModel === "tiered") {
    const tiers = normalizeTiers(input.tiers);
    if (tiers.length === 0) throw new AppError(422, "TIERS_REQUIRED", "Informe ao menos uma faixa de cobrança.");
    if (tiers.filter((t) => t.upTo === null).length > 1) throw new AppError(422, "INVALID_TIERS", "Apenas uma faixa final (sem limite) é permitida.");
    input.tiers = tiers;
  }
}

// Aplica contrato e DNS negociados sem outro fluxo de cadastro. Deve executar
// na MESMA transação que cria ou edita a conta para evitar benefícios parciais.
async function applyServiceContract(t, partner, contract, feeCents, actor) {
  if (!['content', 'both'].includes(partner.kind))
    throw new AppError(422, 'CONTENT_PARTNER_REQUIRED', 'O contrato de conteúdo exige conta de parceiro.');
  const limit = contract.activationLimit;
  if (limit !== null) {
    const inUse = await Activation.count({where:{partnerId:partner.id,status:{[Op.ne]:'revoked'}},transaction:t});
    if (inUse > limit) throw new AppError(409,'LIMIT_BELOW_USAGE',`Existem ${inUse} ativações vinculadas. Não é possível reduzir o limite para ${limit}.`);
  }
  if (contract.dnsLimit !== null && contract.dnsLimit > 0) {
    const [over] = await sequelize.query(`SELECT c.code, count(pool.id)::integer AS count
      FROM partner_codes c JOIN code_server_pools pool ON pool.code_id=c.id
      WHERE c.partner_id=:partnerId AND c.status='active'
      GROUP BY c.id,c.code HAVING count(pool.id) > :maxDns LIMIT 1`,
      {replacements:{partnerId:partner.id,maxDns:contract.dnsLimit},transaction:t});
    if(over.length)throw new AppError(409,'DNS_LIMIT_BELOW_USAGE',`O código ${over[0].code} já utiliza ${over[0].count} DNS.`);
  }
  const mode = limit === null ? 'fixed_unlimited' : 'fixed_limited';
  const existing = await ContentPartnerTerms.findByPk(partner.id, {transaction:t,lock:t.LOCK.UPDATE});
  if(existing?.mode==='credits') throw new AppError(409,'LEGACY_CREDITS_REQUIRE_RECONCILIATION',
    'O parceiro usa créditos. Concilie o saldo antes de migrar para o contrato mensal.');
  const terms = {
    mode, fixedFeeCents: feeCents, activationLimit: limit,
    licensePolicy: contract.licensePolicy, autoPriority:existing?.autoPriority ?? true,
    creditsPerActivation: existing?.creditsPerActivation ?? 1,
    allowWebIssuance: existing?.allowWebIssuance ?? false,
  };
  if (existing) await existing.update(terms,{transaction:t});
  else await ContentPartnerTerms.create({partnerId:partner.id,...terms},{transaction:t});
  if (contract.dnsLimit !== null) {
    const current = await PartnerServicePlan.findByPk(partner.id,{transaction:t,lock:t.LOCK.UPDATE});
    if (current) await current.update({maxServersOverride:contract.dnsLimit},{transaction:t});
    else await PartnerServicePlan.create({partnerId:partner.id,tier:defaultTier(partner.kind),maxServersOverride:contract.dnsLimit},{transaction:t});
  } else {
    const current = await PartnerServicePlan.findByPk(partner.id,{transaction:t,lock:t.LOCK.UPDATE});
    if (current) await current.update({maxServersOverride:null},{transaction:t});
  }
  await audit({actor,action:'partner.service_contract.saved',entityType:'partner',entityId:partner.id,
    metadata:{mode,fixedFeeCents:feeCents,activationLimit:limit,dnsLimit:contract.dnsLimit,licensePolicy:contract.licensePolicy},transaction:t});
}

export async function createPartner(input, actor) {
  if (input.serviceContract && actor?.role !== 'superadmin')
    throw new AppError(403, 'DELTATV_ONLY', 'Somente a DeltaTV define o contrato de serviço.');
  checkCommercial(input);
  const result = await sequelize.transaction(async (t) => {
    const { portalUser, serviceContract, ...data } = input;
    if (serviceContract) {
      data.billingModel = 'fixed';
      data.monthlyFeeCents = data.monthlyFeeCents ?? 0;
      data.deviceLimit = serviceContract.activationLimit;
    }
    const partner = await Partner.create(data, { transaction: t });
    if (serviceContract) await applyServiceContract(t,partner,serviceContract,data.monthlyFeeCents,actor);
    if (portalUser) {
      await AdminUser.create(
        { name: portalUser.name, email: portalUser.email, passwordHash: await hashPassword(portalUser.password), role: "partner", partnerId: partner.id },
        { transaction: t },
      );
    }
    await audit({ actor, action: "partner.create", entityType: "partner", entityId: partner.id, metadata: { slug: partner.slug }, transaction: t });
    return partner;
  });
  if (input.serviceContract) { invalidatePlan(result.id); invalidateServerPools(); clearResolutionCache(); }
  return result;
}

export async function updatePartner(id, input, actor) {
  const updated = await sequelize.transaction(async (t) => {
    const p = await Partner.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!p) throw notFound("Parceiro");
    const {serviceContract, ...updates} = input;
    input = updates;
    if(serviceContract){
      if(actor?.role!=='superadmin') throw new AppError(403,'DELTATV_ONLY','Apenas a DeltaTV altera o contrato.');
      const price = input.monthlyFeeCents ?? p.monthlyFeeCents ?? 0;
      input.billingModel = 'fixed';
      input.monthlyFeeCents = price;
      input.deviceLimit = serviceContract.activationLimit;
      // Editar contrato e parceiro na mesma transação.
      await applyServiceContract(t,p,serviceContract,price,actor);
    }
    const contract=await ContentPartnerTerms.findByPk(id,{transaction:t});
    if(contract?.mode && contract.mode!=="legacy"){
      const expected=contract.mode.startsWith("fixed_")?"fixed":"none";
      if(input.billingModel!==undefined && input.billingModel!==expected ||
        expected==="fixed" && input.monthlyFeeCents!==undefined && input.monthlyFeeCents!==contract.fixedFeeCents ||
        input.kind==="reseller"){
        throw new AppError(409,"CONTENT_CONTRACT_ACTIVE","Altere primeiro as condições no separador Contrato de conteúdo para manter as regras e a cobrança sincronizadas.");
      }
    }
    const merged = { billingModel: p.billingModel, tiers: p.tiers, ...input };
    checkCommercial(merged);
    if (merged.tiers) input.tiers = merged.tiers;
    // Vigência: o término sempre posterior ao início, mesmo quando só um dos dois veio no pedido.
    const startsAt = input.startsAt ?? p.startsAt;
    const endsAt = input.endsAt ?? p.endsAt;
    if ((input.startsAt || input.endsAt) && !(new Date(endsAt) > new Date(startsAt))) throw new AppError(422, "INVALID_PERIOD", "O término deve ser posterior ao início.");
    if (input.deviceLimit !== undefined && input.deviceLimit !== null) {
      const used = await Activation.count({ where: { partnerId: id, status: { [Op.ne]: "revoked" } }, transaction: t });
      if (input.deviceLimit < used && actor?.role !== "superadmin") throw new AppError(409, "LIMIT_BELOW_USAGE", `Existem ${used} dispositivos ativos; reduza-os antes de baixar o limite.`);
    }
    await p.update(input, { transaction: t });
    if (Object.keys(input).length) await markPartnerConfigured(id, actor, t);
    await audit({ actor, action: "partner.update", entityType: "partner", entityId: id, metadata: input, transaction: t });
    return p;
  });
  clearMirrorAuth();
  if (updated && updated.kind !== 'reseller') {
    invalidatePlan(id);
    invalidateServerPools();
    clearResolutionCache();
    clearContractAccessCache();
  }
  return updated;
}

const TRANSITIONS = {
  suspend: { from: ["active"], to: "suspended", reason: true },
  block: { from: ["active", "suspended"], to: "blocked", reason: true },
  reactivate: { from: ["suspended", "blocked"], forceFrom: ["cancelled"], to: "active" },
  cancel: { from: ["active", "suspended", "blocked"], to: "cancelled", reason: true },
};

/** Afeta TODOS os dispositivos da parceria (qualquer código usado na ativação) na próxima requisição. */
export async function changePartnerStatus(id, action, { reason, force = false }, actor, ownerAdminId = undefined) {
  const rule = TRANSITIONS[action];
  if (!rule) throw new AppError(422, "INVALID_ACTION", "Ação inválida.");
  const changed = await sequelize.transaction(async (t) => {
    // Admin sempre resolve a posse dentro da transação e sob o lock, sem IDOR.
    const where = ownerAdminId === undefined ? { id } : { id, ownerAdminId };
    const p = await Partner.findOne({ where, transaction: t, lock: t.LOCK.UPDATE });
    if (!p) throw notFound("Parceiro");
    // O admin dono da rede pode ativar uma conta que aguarda pagamento (cortesia ou recebimento
    // fora do sistema). A decisão é conferida SOB o lock e fica registrada na auditoria.
    const unpaidActivation = ownerAdminId !== undefined && action === "reactivate" && p.statusReason === "awaiting_payment";
    if (!rule.from.includes(p.status) && !(force && rule.forceFrom?.includes(p.status))) {
      if (rule.forceFrom?.includes(p.status)) throw new AppError(403, "SUPERADMIN_ONLY", "Somente o superadmin pode reativar uma parceria cancelada.");
      throw new AppError(409, "INVALID_STATE", `Não é possível '${action}' uma parceria '${p.status}'.`);
    }
    if (rule.reason && !reason) throw new AppError(422, "REASON_REQUIRED", "Informe o motivo.");
    const previous = p.status;
    // A conta nasceu no ato da criação; ao ativar sem pagamento a validade do plano conta a partir de hoje.
    let period = {};
    if (unpaidActivation) {
      const servicePlan = await PartnerServicePlan.findByPk(p.id, { transaction: t });
      const catalog = servicePlan?.tier
        ? await ServicePlanCatalog.findOne({ where: { key: servicePlan.tier, ownerAdminId }, transaction: t }) : null;
      if (catalog?.validityDays > 0) {
        const now = new Date();
        period = { startsAt: now, endsAt: new Date(now.getTime() + catalog.validityDays * 86400_000) };
      }
    }
    await p.update({ status: rule.to, statusReason: action === "reactivate" ? null : reason ?? null, ...period }, { transaction: t });
    await audit({ actor, action: `partner.${action}`, entityType: "partner", entityId: id, metadata: { from: previous, to: rule.to, reason, ...(previous === "cancelled" ? { forced: true } : {}), ...(unpaidActivation ? { activatedWithoutPayment: true } : {}) }, transaction: t });
    return p;
  });
  clearMirrorAuth(); // afeta todos os dispositivos da parceria: o espelho não pode seguir autorizando pelo cache
  return changed;
}

/** Manual renewal by DeltaTV using the existing partner account and contract.
 * No payment is fabricated; this is an audited administrative concession. */
export async function renewPartnerOneMonth(id, actor) {
  const renewed = await sequelize.transaction(async t => {
    const p=await Partner.findByPk(id,{transaction:t,lock:t.LOCK.UPDATE});
    if(!p)throw notFound("Parceiro");
    const oldEnd=p.endsAt;
    const base=new Date(Math.max(Date.now(),oldEnd?new Date(oldEnd).getTime():0));
    // UTC calendar month, clamped: Jan 31 -> Feb 28/29 (not March 2/3).
    const day=base.getUTCDate();
    const next=new Date(base);
    next.setUTCDate(1);
    next.setUTCMonth(next.getUTCMonth()+1);
    const lastDay=new Date(Date.UTC(next.getUTCFullYear(),next.getUTCMonth()+1,0)).getUTCDate();
    next.setUTCDate(Math.min(day,lastDay));
    await p.update({endsAt:next},{transaction:t});
    await audit({actor,action:"partner.renew.one_month_manual",entityType:"partner",entityId:id,
      metadata:{previousEnd:oldEnd,newEnd:next,mode:"administrative_manual_grant",paymentConfirmed:false},transaction:t});
    return p;
  });
  clearMirrorAuth();
  clearContractAccessCache?.();
  return renewed;
}

export async function renewPartner(id, { endsAt }, actor) {
  const renewed = await sequelize.transaction(async (t) => {
    const p = await Partner.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!p) throw notFound("Parceiro");
    const next = new Date(endsAt);
    if (next <= p.startsAt) throw new AppError(422, "INVALID_DATE", "A data de término deve ser posterior ao início.");
    const previous = p.endsAt;
    await p.update({ endsAt: next }, { transaction: t });
    await audit({ actor, action: "partner.renew", entityType: "partner", entityId: id, metadata: { from: previous, to: next }, transaction: t });
    return p;
  });
  clearMirrorAuth();
  return renewed;
}

/* ---------- Códigos curtos de parceria (únicos em toda a plataforma) ---------- */

// Gera um código numérico livre: começa com 4 dígitos e aumenta o tamanho se o espaço estiver cheio.
async function generateFreeCode() {
  // Gerado: 4 dígitos numéricos; se o espaço de 4 estiver cheio, 6 dígitos. Letras só quando a revenda digita o código.
  for (const length of [4, 6]) {
    for (let i = 0; i < 40; i++) {
      const candidate = randomNumericCode(length);
      if ((await PartnerCode.count({ where: { code: candidate } })) === 0) return candidate;
    }
  }
  throw new AppError(503, "CODE_GENERATION_FAILED", "Não foi possível gerar um código livre. Tente novamente.");
}

// Para validação em tempo real na tela (o banco continua sendo a garantia final de unicidade).
export async function checkCode(raw) {
  const code = normalizeShortCode(raw);
  const problem = shortCodeProblem(code);
  if (problem) return { code, valid: false, available: false, message: problem };
  const taken = (await PartnerCode.count({ where: { code } })) > 0;
  return { code, valid: true, available: !taken, message: taken ? "Este código já foi utilizado (inclusive se foi excluído) e não pode ser reaproveitado." : "Código disponível." };
}

/**
 * Resolve o servidor do código. `providerId` informado: precisa ser DESTE parceiro e estar ativo.
 * Omitido (undefined): se o parceiro tem exatamente um servidor, usa-o; senão fica NULL (comportamento antigo:
 * a ativação testa os servidores ativos do parceiro).
 */
async function resolveProviderId(partnerId, providerId, transaction) {
  if (providerId === undefined) {
    const all = await PartnerProvider.findAll({ where: { partnerId, deletedAt: null }, attributes: ["id"], limit: 2, transaction });
    return all.length === 1 ? all[0].id : null;
  }
  if (providerId === null) return null;
  const provider = await PartnerProvider.findOne({ where: { id: providerId, partnerId, deletedAt: null }, transaction });
  if (!provider) throw new AppError(422, "INVALID_PROVIDER", "Servidor inválido para esta parceria.");
  if (provider.status !== "active") throw new AppError(422, "PROVIDER_DISABLED", "O servidor escolhido está desativado.");
  return provider.id;
}

/**
 * Painel da revenda: cada DNS tem o seu próprio código e um código tem um único DNS (sem failover/pool).
 * Vale só para um código vivo (não revogado nem excluído) por servidor.
 */
async function assertProviderFree(partnerId, providerId, exceptCodeId, transaction) {
  // Trava a linha do servidor: dois pedidos ao mesmo tempo não conseguem criar dois códigos para o mesmo DNS.
  if (transaction) await PartnerProvider.findByPk(providerId, { attributes: ["id"], transaction, lock: transaction.LOCK.UPDATE });
  const where = { partnerId, providerId, deletedAt: null, status: { [Op.ne]: "revoked" } };
  if (exceptCodeId) where.id = { [Op.ne]: exceptCodeId };
  const other = await PartnerCode.findOne({ where, attributes: ["id", "code"], transaction });
  if (other) throw new AppError(409, "PROVIDER_ALREADY_HAS_CODE", `Este DNS já tem o código ${other.code}. Cada DNS tem o seu próprio código e um código só pode ter um DNS.`);
}

/**
 * Licença (duração em meses) do código.
 *  - Revendedor: todo código precisa estar atrelado a uma licença do estoque dele, e o estoque precisa ter essa duração.
 *  - Conteúdo: não tem estoque; o código não pode ter licença. "Conteúdo e revendedor": opcional.
 * `current` = valor atual do código (na edição): manter o mesmo valor não exige saldo de novo.
 */
async function resolveLicenseMonths(partner, licenseMonths, { transaction, current } = {}) {
  if (licenseMonths === undefined) return current ?? null;
  if (licenseMonths === null) {
    if (partner.kind === "reseller") {
      throw new AppError(422, "LICENSE_MONTHS_REQUIRED", "Todo código de revendedor precisa estar atrelado a uma licença do seu estoque.");
    }
    return null;
  }
  if (!STOCK_KINDS.includes(partner.kind)) {
    throw new AppError(422, "CODE_LICENSE_NOT_ALLOWED", "Só cadastros do tipo Revendedor (ou Conteúdo e revendedor) têm licenças em estoque.");
  }
  if (licenseMonths !== current && (await quantityOf(partner.id, licenseMonths, transaction)) < 1) {
    throw new AppError(422, "NO_STOCK_FOR_DURATION", `Não há licença de ${licenseMonths} ${licenseMonths === 1 ? "mês" : "meses"} no estoque. Lance licenças dessa duração antes de criar o código.`);
  }
  return licenseMonths;
}

/** `code` informado = código escolhido (409 se já existir); omitido = gerado automaticamente. */
export async function createCode(partnerId, { code, label, maxActivations, expiresAt, providerId, licenseMonths }, actor, { oneServerPerCode = false } = {}) {
  if (oneServerPerCode && !providerId) throw new AppError(422, "PROVIDER_REQUIRED", "Escolha o DNS deste código. Cada código tem um único DNS.");
  const partner = await Partner.findByPk(partnerId);
  if (!partner) throw notFound("Parceiro");
  if (["cancelled", "blocked"].includes(partner.status)) throw new AppError(409, "INVALID_STATE", "Parceria não permite novos códigos.");

  const chosen = code ? normalizeShortCode(code) : null;
  if (chosen) {
    const problem = shortCodeProblem(chosen);
    if (problem) throw new AppError(422, "INVALID_CODE_FORMAT", problem);
  }

  for (let attempt = 0; attempt < 6; attempt++) {
    const value = chosen ?? (await generateFreeCode());
    try {
      return await sequelize.transaction(async (t) => {
        const resolvedProviderId = await resolveProviderId(partnerId, providerId, t);
        if (oneServerPerCode) await assertProviderFree(partnerId, resolvedProviderId, null, t);
        // Painel da revenda: o código NÃO tem licença. O dispositivo fica atrelado à revenda e segue a vigência do painel dela.
        const months = oneServerPerCode ? null : await resolveLicenseMonths(partner, licenseMonths ?? null, { transaction: t });
        const row = await PartnerCode.create(
          {
            partnerId, code: value, label: label ?? null, maxActivations: maxActivations ?? null, expiresAt: expiresAt ?? null,
            providerId: resolvedProviderId, licenseMonths: months, createdBy: actor.id,
          },
          { transaction: t },
        );
        await audit({
          actor, action: "partner.code.create", entityType: "partner", entityId: partnerId,
          metadata: { codeId: row.id, code: value, generated: !chosen, providerId: resolvedProviderId, licenseMonths: months }, transaction: t,
        });
        return { id: row.id, code: row.code, providerId: row.providerId, licenseMonths: row.licenseMonths };
      });
    } catch (e) {
      if (!(e instanceof UniqueConstraintError)) throw e;
      // Corrida: outro código igual foi gravado entre a checagem e o insert.
      if (chosen) throw new AppError(409, "CODE_TAKEN", "Este código já está em uso por outra parceria. Escolha outro.");
    }
  }
  throw new AppError(503, "CODE_GENERATION_FAILED", "Não foi possível gerar um código livre. Tente novamente.");
}

export async function listCodes(partnerId) {
  const [codes, stock] = await Promise.all([findCodes(partnerId), stockMap(partnerId)]);
  return codes.map((c) => codeOut(c, stock));
}

/**
 * Edita um código existente (inclusive apontá-lo para outro servidor). Só vale para NOVAS ativações:
 * dispositivos já ativados mantêm o servidor que usam hoje.
 */
export async function updateCode(partnerId, codeId, input, actor, { oneServerPerCode = false } = {}) {
  const updated = await sequelize.transaction(async (t) => {
    const partner = await Partner.findByPk(partnerId, { transaction: t, lock: t.LOCK.UPDATE });
    const c = await PartnerCode.findOne({ where: { id: codeId, partnerId, deletedAt: null }, transaction: t, lock: t.LOCK.UPDATE });
    if (!partner || !c) throw notFound("Código");
    const patch = {};
    for (const k of ["label", "maxActivations", "expiresAt", "allowWebIssuance"]) if (input[k] !== undefined) patch[k] = input[k];
    if (oneServerPerCode && input.providerId !== undefined && input.providerId !== c.providerId) {
      throw new AppError(409, "PROVIDER_LOCKED", "Cada código tem o seu próprio DNS. Para trocar o DNS, altere o endereço dele em Servidores (DNS): o código continua o mesmo.");
    }
    if (input.providerId !== undefined && input.providerId !== c.providerId) {
      patch.providerId = await resolveProviderId(partnerId, input.providerId, t);
      // Alteração manual do destino principal tem precedência sobre o pool anterior.
      await CodeServerPool.destroy({where:{codeId},transaction:t});
    }
    // Só vale para NOVAS ativações: licenças já vendidas por este código não mudam.
    if (input.licenseMonths !== undefined) {
      // No painel da revenda não existe licença por código: qualquer valor vira "sem licença" (atrelado ao painel).
      patch.licenseMonths = oneServerPerCode ? null : await resolveLicenseMonths(partner, input.licenseMonths, { transaction: t, current: c.licenseMonths });
    }
    if (patch.maxActivations != null) {
      const used = await Activation.count({ where: { partnerCodeId: c.id, status: { [Op.ne]: "revoked" } }, transaction: t });
      if (patch.maxActivations < used && actor?.role !== "superadmin") throw new AppError(409, "LIMIT_BELOW_USAGE", `Este código tem ${used} ativações; o limite não pode ser menor.`);
    }
    await c.update(patch, { transaction: t });
    await audit({ actor, action: "partner.code.update", entityType: "partner", entityId: partnerId, metadata: { codeId, ...patch }, transaction: t });
    return c;
  });
  if (input.providerId !== undefined) {
    const {invalidateServerPools}=await import("../provider-monitor/code-pool.service.js");
    invalidateServerPools(codeId);
  }
  return codeOut(await PartnerCode.findByPk(updated.id, {
    attributes: { include: [[sequelize.literal(CODE_ACTIVATIONS), "activationCount"]] },
    include: [{ model: PartnerProvider, as: "provider", attributes: ["id", "name", "baseUrl", "status"], required: false }],
  }), await stockMap(partnerId));
}

// Revogar um código impede NOVAS ativações; dispositivos já ativados permanecem vinculados à parceria.
export async function revokeCode(partnerId, codeId, actor) {
  const result=await sequelize.transaction(async (t) => {
    await Partner.findByPk(partnerId, { transaction: t, lock: t.LOCK.UPDATE }); // mesma ordem de locks da ativação
    const c = await PartnerCode.findOne({ where: { id: codeId, partnerId, deletedAt: null }, transaction: t, lock: t.LOCK.UPDATE });
    if (!c) throw notFound("Código");
    await c.update({ status: "revoked" }, { transaction: t });
    await audit({ actor, action: "partner.code.revoke", entityType: "partner", entityId: partnerId, metadata: { codeId }, transaction: t });
    return c;
  });
  clearContractAccessCache();
  return result;
}
