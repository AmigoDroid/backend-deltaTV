import { QueryTypes } from "sequelize";
import { sequelize, PlatformSetting } from "../../db/models/index.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { FEATURES } from "./registry.js";

/** Quem é beta e em que situação está cada novidade: um registro só, guardado por poucos segundos na memória. */
const KEY = "revenda_beta", TTL = 5_000;
export const FEATURE_STATES = ["off", "beta", "all"];
const select = (sql, replacements = {}, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
const normal = (v) => ({ accounts: Array.isArray(v?.accounts) ? v.accounts : [], features: v?.features ?? {} });
let cache = null;
async function current() {
  if (!cache || cache.at < Date.now() - TTL) cache = { at: Date.now(), value: normal((await PlatformSetting.findByPk(KEY))?.value) };
  return cache.value;
}
const saved = (value, key) => (FEATURE_STATES.includes(value.features[key]?.state) ? value.features[key].state : null);
/** Uma chave antiga já liberada para todos (`before`) libera a nova, a não ser que a nova esteja desligada. */
const stateIn = (value, key) => { const own = saved(value, key); return own !== "off" && (FEATURES[key]?.before || []).some((k) => saved(value, k) === "all") ? "all" : own || "beta"; };

/** Muda com a linha travada: duas mudanças ao mesmo tempo não se perdem. */
async function change(apply) {
  const out = await sequelize.transaction(async (transaction) => {
    await select(`SELECT pg_advisory_xact_lock(hashtext(:k))`, { k: KEY }, transaction);
    const value = normal((await PlatformSetting.findByPk(KEY, { transaction }))?.value);
    const result = await apply(value, transaction);
    await PlatformSetting.upsert({ key: KEY, value }, { transaction });
    return result;
  });
  cache = null;
  return out;
}

/** O que esta conta enxerga: { beta, features: [chaves ligadas], testing: [novidades em teste] }. */
export async function featuresOf(partnerId) {
  const value = await current(), beta = value.accounts.includes(partnerId);
  const keys = Object.keys(FEATURES).filter((key) => { const s = stateIn(value, key); return s === "all" || (s === "beta" && beta); });
  return { beta, features: keys, testing: beta ? keys.filter((k) => stateIn(value, k) === "beta").map((key) => ({ key, title: FEATURES[key].title, description: FEATURES[key].description })) : [] };
}
export const featureOn = async (key, partnerId) => (await featuresOf(partnerId)).features.includes(key);
/** Situação geral: "off", "beta" ou "all". */
export const featureState = async (key) => stateIn(await current(), key);
/** Trava a rota no servidor: esconder o botão na tela não basta. */
export const requireFeature = (key) => async (req, _res, next) => {
  if (!(await featureOn(key, req.user.partnerId))) throw new AppError(403, "FEATURE_NOT_AVAILABLE", "Esta novidade ainda não está liberada para a sua conta.");
  next();
};

/* ---------- Superadmin ---------- */
export async function betaSettings() {
  cache = null;
  const value = await current();
  const accounts = value.accounts.length ? await select(`SELECT p.id, p.name, p.contact_email AS email, COALESCE(u.name, 'DeltaTV') AS network FROM partners p LEFT JOIN admin_users u ON u.id=p.owner_admin_id
    WHERE p.id IN (:ids) AND p.status<>'deleted' AND p.panel_plan IS NOT NULL ORDER BY lower(p.name)`, { ids: value.accounts }) : [];
  return { accounts, features: Object.entries(FEATURES).map(([key, f]) => ({ key, title: f.title, description: f.description, demo: Boolean(f.demo), state: stateIn(value, key), changedAt: value.features[key]?.at ?? null })) };
}
export async function setBeta(partnerId, enabled, actor) {
  const [p] = await select(`SELECT id, name FROM partners WHERE id=:partnerId AND panel_plan IS NOT NULL AND status<>'deleted'`, { partnerId });
  if (!p) throw notFound("Conta");
  await change(async (value, transaction) => {
    value.accounts = [...new Set([...value.accounts.filter((x) => x !== partnerId), ...(enabled ? [partnerId] : [])])];
    await audit({ actor, action: enabled ? "revenda.beta.add" : "revenda.beta.remove", entityType: "partner", entityId: partnerId, transaction });
  });
  return betaSettings();
}
/** `notify`: ao liberar para todos, avisa no sino de cada revenda, uma vez por novidade. */
export async function setFeature(key, { state, notify = false }, actor) {
  const f = Object.hasOwn(FEATURES, key) ? FEATURES[key] : null;
  if (!f) throw notFound("Novidade");
  if (f.demo && state === "all") throw new AppError(422, "FEATURE_DEMO", "Esta é só um exemplo para conferir o beta. Ela não vai para todos.");
  await change(async (value, transaction) => {
    value.features[key] = { state, at: new Date().toISOString() }; for (const k of f.before || []) delete value.features[k]; // daqui em diante só esta vale
    await audit({ actor, action: "revenda.feature.state", entityType: "revenda_feature", entityId: key, metadata: { state, notify }, transaction });
    if (state === "all" && notify) await sequelize.query(`INSERT INTO panel_alerts (partner_id, kind, title, message, severity, link, dedupe_key)
      SELECT id, 'news', :title, :message, 'info', :link, :dedupe FROM partners WHERE panel_plan IS NOT NULL AND status='active' AND ends_at > now()
      ON CONFLICT (partner_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`, { transaction, replacements: { title: `Novidade: ${f.title}`.slice(0, 140), message: f.description, link: f.link ?? null, dedupe: `feature:${key}` } });
  });
  return betaSettings();
}
