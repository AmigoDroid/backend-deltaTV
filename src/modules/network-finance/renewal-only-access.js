/** Expired network-linked partner receives ONLY read-only renewal access.
 * Never allow suspended, blocked, cancelled or non-network accounts. */
import { effectivePartnerStatus } from '../access/access.policy.js';
export function isNetworkRenewalOnlyPartner(partner) {
  // Painel de Revenda tem a própria regra de vencimento (as rotas de /revenda bloqueiam o que for preciso).
  return Boolean(partner?.ownerAdminId && !partner.panelPlan && partner?.status === 'active' && effectivePartnerStatus(partner) === 'expired');
}
export function isNetworkPortalAccessible(partner,audience) {
  if (!partner) return false;
  if (effectivePartnerStatus(partner) === 'active') return true;
  // Painel de Revenda vencido ainda entra para ver a situação e renovar (as rotas bloqueiam o resto).
  if (audience === 'partner' && partner.panelPlan && partner.status === 'active') return true;
  return audience === 'content_partner' && isNetworkRenewalOnlyPartner(partner);
}
