import { Partner, PartnerApp, PartnerServicePlan, ServicePlanCatalog, WhiteLabelApp } from '../../db/models/index.js';
import { defaultTier, featuresFor, inheritedPlanOverrides } from '../service-plans/plan.rules.js';
import { sequelize } from '../../db/models/index.js';
import { QueryTypes } from 'sequelize';
import { AppError } from '../../shared/errors.js';

// As vagas de app do plano são um único "pool": apps de plataforma (PartnerApp) + apps white-label do parceiro.
// Apps white-label liberados pelo superadmin por fora do plano (plan_override) NÃO ocupam vaga.
export async function usedAppSlots(partnerId, transaction) {
  const [platformApps, whiteLabelApps] = await Promise.all([
    PartnerApp.count({ where: { partnerId, status: ['active', 'paused'] }, transaction }),
    WhiteLabelApp.count({ where: { partnerId, planOverride: false, status: ['active', 'suspended'] }, transaction }),
  ]);
  return platformApps + whiteLabelApps;
}

export const slotError = () => new AppError(409, 'APP_SLOT_UNAVAILABLE', 'Seu plano não inclui app próprio disponível. Faça upgrade.');

// O lock do parceiro é obrigatório em TODO caminho que cria um vínculo; serializa claims simultâneos.
export async function effectiveAppSlots(partnerId, transaction, { lock = false } = {}) {
  if (lock) {
    const partner = await Partner.findByPk(partnerId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!partner) throw new AppError(404, 'PARTNER_NOT_FOUND', 'Parceiro não encontrado.');
  }
  const partner = await Partner.findByPk(partnerId, { transaction });
  if (!partner) throw new AppError(404, 'PARTNER_NOT_FOUND', 'Parceiro não encontrado.');
  const assigned = await PartnerServicePlan.findByPk(partnerId, { transaction });
  // Bloqueia downgrade concorrente do catálogo durante claim/atribuição.
  const catalog = await ServicePlanCatalog.findByPk(assigned?.tier || defaultTier(partner.kind), { transaction, ...(lock ? { lock: transaction.LOCK.SHARE } : {}) });
  // Mesma política de getServicePlan(): cópia do pacote não vira exceção.
  // A consulta usa o snapshot já existente; não há tabela ou migration nova.
  const [packageAssignment] = assigned?.maxAppsOverride!=null
    ? await sequelize.query(`SELECT package_snapshot AS "packageSnapshot",
      to_jsonb(a)->'live_snapshot'->'explicitOverrides' AS "explicitOverrides"
      FROM partner_service_package_assignments a
      WHERE a.partner_id=:partnerId`,{
      replacements:{partnerId},transaction,type:QueryTypes.SELECT}) : [];
  const tier=assigned?.tier || defaultTier(partner.kind);
  const overrides=inheritedPlanOverrides({tier,maxAppsOverride:assigned?.maxAppsOverride},
    packageAssignment?.packageSnapshot,packageAssignment?.explicitOverrides);
  const included=catalog ? Number(featuresFor(tier,overrides,catalog).maxApps??0) : 0;
  const used = await usedAppSlots(partnerId, transaction);
  return { included, used, available: Math.max(0, included - used), plan: catalog?.name ?? null };
}

export async function assertAppSlot(partnerId, transaction) {
  const slots = await effectiveAppSlots(partnerId, transaction, { lock: true });
  if (slots.available < 1) throw slotError();
  return slots;
}

export async function assertNoSlotDowngrade(partnerId, limit, transaction) {
  const used = await usedAppSlots(partnerId, transaction);
  if (used > limit) throw new AppError(409, 'APP_SLOTS_EXCEED_PLAN', `Este parceiro possui ${used} aplicativo(s). Desvincule antes de reduzir as vagas para ${limit}.`);
}
