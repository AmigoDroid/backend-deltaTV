import { QueryTypes } from "sequelize";
import { sequelize, PlatformSetting } from "../../db/models/index.js";
import { audit } from "../../shared/audit.js";
import { clearMirrorAuth } from "../mirror/mirror.cache.js";
import { PANEL_DEFAULTS } from "./panel.policy.js";

const KEY = "revenda_panel";

export async function getPanelSettings(transaction) {
  const row = await PlatformSetting.findByPk(KEY, { transaction });
  return { ...PANEL_DEFAULTS, ...(row?.value || {}) };
}

/** Só o Superadmin chama. Limite do teste e carência valem na hora também para as contas já existentes. */
export async function savePanelSettings(patch, actor) {
  const saved = await sequelize.transaction(async (transaction) => {
    const value = { ...(await getPanelSettings(transaction)), ...patch };
    await PlatformSetting.upsert({ key: KEY, value }, { transaction });
    await sequelize.query(`UPDATE partners SET device_limit=:limit, updated_at=now() WHERE panel_plan='trial'`,
      { replacements: { limit: value.trialClientLimit }, transaction, type: QueryTypes.RAW });
    await sequelize.query(`UPDATE partners SET panel_grace_days=:grace, updated_at=now() WHERE panel_plan='paid'`,
      { replacements: { grace: value.graceDays }, transaction, type: QueryTypes.RAW });
    await audit({ actor, action: "revenda.settings.update", entityType: "platform_settings", entityId: KEY, metadata: value, transaction });
    return value;
  });
  clearMirrorAuth();
  return saved;
}
