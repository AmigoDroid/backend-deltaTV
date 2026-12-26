import { QueryTypes } from "sequelize";
import { sequelize, PlatformSetting } from "../../db/models/index.js";
import { audit } from "../../shared/audit.js";
import { clearMirrorAuth } from "../mirror/mirror.cache.js";
import { PANEL_DEFAULTS } from "./panel.policy.js";
import { assertRule } from "./credit-price.service.js";

const KEY = "revenda_panel";

/**
 * Regras em vigor numa rede. `ownerAdminId` é o Admin dono da rede; null = rede principal da DeltaTV.
 * A rede de um Admin segue a principal só até ele salvar as próprias regras; depois são independentes.
 */
export async function getPanelSettings(ownerAdminId, transaction) {
  const row = await PlatformSetting.findByPk(KEY, { transaction });
  const main = { ...PANEL_DEFAULTS, ...(row?.value || {}) };
  if (!ownerAdminId) return main;
  const [own] = await sequelize.query(`SELECT settings FROM revenda_pro_networks WHERE network_id=:id`,
    { replacements: { id: ownerAdminId }, type: QueryTypes.SELECT, transaction });
  if (!own?.settings) return main;
  // Rede com regras próprias não herda os degraus nem o preço máximo que a DeltaTV definir depois na rede principal.
  const { stepMode, stepValue, maxPriceCents, resellerPricing } = PANEL_DEFAULTS;
  // Com preço próprio, também não usa as faixas por quantidade da DeltaTV: 1 crédito saía pelo valor da rede e 50 pelo da DeltaTV.
  const priceTiers = own.settings.priceCents != null ? PANEL_DEFAULTS.priceTiers : main.priceTiers;
  return { ...main, stepMode, stepValue, maxPriceCents, resellerPricing, priceTiers, ...own.settings };
}

/** Salva as regras de UMA rede. Limite do teste e carência valem na hora também para as contas dela. */
export async function savePanelSettings(patch, actor, ownerAdminId = null) {
  const saved = await sequelize.transaction(async (transaction) => {
    const value = { ...(await getPanelSettings(ownerAdminId, transaction)), ...patch };
    assertRule({ mode: value.stepMode, value: value.stepValue, maxCents: value.maxPriceCents }, { base: value.priceCents, tiers: value.priceTiers }, { needsCap: value.resellerPricing });
    let scope;
    if (ownerAdminId) {
      await sequelize.query(`INSERT INTO revenda_pro_networks(network_id, settings) VALUES(:id, CAST(:value AS jsonb))
        ON CONFLICT (network_id) DO UPDATE SET settings=EXCLUDED.settings, updated_at=now()`,
      { replacements: { id: ownerAdminId, value: JSON.stringify(value) }, transaction, type: QueryTypes.RAW });
      scope = "owner_admin_id=:owner";
    } else {
      await PlatformSetting.upsert({ key: KEY, value }, { transaction });
      // A rede principal e as que ainda não têm regras próprias.
      scope = "(owner_admin_id IS NULL OR owner_admin_id NOT IN (SELECT network_id FROM revenda_pro_networks WHERE settings IS NOT NULL))";
    }
    const replacements = { owner: ownerAdminId, limit: value.trialClientLimit, grace: value.graceDays };
    await sequelize.query(`UPDATE partners SET device_limit=:limit, updated_at=now() WHERE panel_plan='trial' AND ${scope}`,
      { replacements, transaction, type: QueryTypes.RAW });
    await sequelize.query(`UPDATE partners SET panel_grace_days=:grace, updated_at=now() WHERE panel_plan='paid' AND ${scope}`,
      { replacements, transaction, type: QueryTypes.RAW });
    await audit({ actor, action: "revenda.settings.update", entityType: ownerAdminId ? "revenda_network" : "platform_settings",
      entityId: ownerAdminId || KEY, metadata: value, transaction });
    return value;
  });
  clearMirrorAuth();
  return saved;
}
