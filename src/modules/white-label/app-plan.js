import { AppError } from '../../shared/errors.js';
import { effectiveAppSlots, assertAppSlot } from '../client-apps/app-entitlement.js';

// Regra de negócio: o PLANO do parceiro manda. Sem vaga de app no plano, o parceiro não usa app próprio.
// Exceção: o superadmin pode liberar um app por fora do plano (plan_override).
export const planBlocked = (slots) => new AppError(403, 'APP_PLAN_NOT_SUPPORTED',
  slots?.included > 0
    ? 'O plano do parceiro atingiu o limite de apps próprios. Faça upgrade do plano ou libere por fora do plano (superadmin).'
    : 'O plano deste parceiro não inclui app próprio. Faça upgrade do plano ou libere por fora do plano (superadmin).');

export const isSuperadmin = (actor) => actor?.role === 'superadmin';

/** Antes de ocupar uma vaga (autorizar/ativar app): lança APP_PLAN_NOT_SUPPORTED, salvo override do superadmin. */
export async function assertPlanAllowsApp(partnerId, { override = false, actor, transaction } = {}) {
  if (override) {
    if (!isSuperadmin(actor)) throw new AppError(403, 'OVERRIDE_SUPERADMIN_ONLY', 'Somente o superadmin pode liberar um app por fora do plano.');
    return { bypassed: true };
  }
  try { await assertAppSlot(partnerId, transaction); }
  catch (error) {
    if (error.code === 'APP_SLOT_UNAVAILABLE') throw planBlocked(await effectiveAppSlots(partnerId, transaction));
    throw error;
  }
  return { bypassed: false };
}

/** Verificação em tempo de execução (ativação e renovação de sessão): o plano ainda precisa incluir app. */
export async function assertPlanStillIncludesApps(app) {
  if (app.planOverride) return;
  const slots = await effectiveAppSlots(app.partnerId);
  if (slots.included < 1) throw planBlocked(slots);
}
