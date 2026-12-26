import { sequelize } from "../../db/models/index.js";
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { broadcastDeviceHint } from "../../realtime/device-channel.js";
import { colorProblem, DEFAULT_COLORS, DEFAULT_CONFIG, FILTERS, GRADIENTS } from "./theme.schema.js";
import { fileUrl, removeImage, removeLooseFiles, storeImage } from "./theme.storage.js";
import { readyName } from "./theme.tv-image.js";

/**
 * "Personalizar Sistema": tema dos aplicativos por revenda. Como na marca do painel, quem não tem tema próprio usa o da
 * revenda de cima mais próxima; sem nenhum, o app fica no visual padrão.
 *
 * O app guarda o tema no aparelho e só baixa de novo quando a versão muda: a versão vai junto de GET /client/xtream
 * (que o app já consulta ao abrir) e o canal em tempo real avisa na hora ("theme").
 */
export const NO_THEME = "0";
const DAILY_UPLOADS = 40;
/** Condição SQL (tabela com o apelido t): o tema anterior ainda está no prazo de 30 dias. */
const RESTORABLE = "t.previous_at > now() - interval '30 days'";
const q = (sql, replacements = {}, transaction) => sequelize.query(sql, { replacements, type: "SELECT", transaction });
const versionOf = (row) => (row ? `${String(row.partnerId).slice(0, 8)}-${row.version}` : NO_THEME);

async function effectiveRow(partnerId) {
  if (!partnerId) return null;
  const [row] = await q(`WITH RECURSIVE up AS (
      SELECT id, parent_partner_id, 0 AS depth FROM partners WHERE id = :partnerId
      UNION ALL SELECT p.id, p.parent_partner_id, up.depth + 1 FROM partners p JOIN up ON p.id = up.parent_partner_id WHERE up.depth < 12)
    SELECT t.partner_id AS "partnerId", t.version, t.config, up.depth, p.name AS "partnerName"
    FROM up JOIN app_themes t ON t.partner_id = up.id AND t.enabled JOIN partners p ON p.id = up.id
    ORDER BY up.depth LIMIT 1`, { partnerId });
  return row || null;
}

/** Junta o que foi salvo com o padrão: um tema antigo continua válido quando surgir um campo novo. */
const complete = (config = {}) => ({ ...DEFAULT_CONFIG, ...config,
  colors: { ...DEFAULT_CONFIG.colors, ...config.colors }, effects: { ...DEFAULT_CONFIG.effects, ...config.effects } });

/** JSON que os aplicativos recebem (igual para todas as plataformas). */
export function themeJson(row) {
  if (!row) return null;
  const c = complete(row.config);
  return { schema: 1, version: versionOf(row), appName: c.appName,
    images: { logo: fileUrl(c.logo), background: fileUrl(c.background),
    // Já em 1280 × 720 com desfoque, saturação e filtro aplicados: para aparelhos que não sabem tratar imagem (Roku).
    backgroundTv: fileUrl(readyName(c.background, c.effects)) }, colors: c.colors, effects: c.effects };
}

/** Dona do tema para um aparelho: a revenda da lista em uso (ou a dona da licença). */
const ownerOf = (activation) => activation?.partnerId || activation?.GrantedLicense?.ownerPartnerId || activation?.License?.ownerPartnerId || null;
/** Versão do tema deste aparelho. Uma falha aqui nunca pode impedir a TV de abrir: devolve null e o app mantém o que tem. */
export async function themeVersionFor(activation) {
  try { return versionOf(await effectiveRow(ownerOf(activation))); }
  catch (e) { console.warn("[app-theme]", e.message); return null; }
}
export async function themeForDevice(activation, known) {
  const row = await effectiveRow(ownerOf(activation));
  const version = versionOf(row);
  return known === version ? { version, unchanged: true } : { version, unchanged: false, theme: themeJson(row) };
}

export async function themeSettings(partnerId) {
  const [own] = await q(`SELECT config, enabled, version, updated_at AS "updatedAt",
      CASE WHEN ${RESTORABLE} THEN previous END AS previous, previous_at AS "previousAt" FROM app_themes t WHERE partner_id = :partnerId`, { partnerId });
  const row = await effectiveRow(partnerId);
  const config = complete(own?.enabled ? own.config : {});
  return {
    active: !!own?.enabled, config, version: versionOf(row), updatedAt: own?.enabled ? own.updatedAt : null,
    images: { logo: fileUrl(config.logo), background: fileUrl(config.background) },
    from: !row ? "default" : row.depth === 0 ? "own" : "upline", fromName: row?.depth > 0 ? row.partnerName : null,
    previous: own?.previous ? { appName: own.previous.appName || null, at: own.previousAt } : null, // tema que pode ser restaurado
    defaults: { colors: DEFAULT_COLORS, effects: DEFAULT_CONFIG.effects }, filters: FILTERS, gradients: GRADIENTS,
  };
}

export async function uploadThemeImage(partnerId, kind, bytes, actor) {
  const [{ n }] = await q(`SELECT count(*)::int AS n FROM app_theme_files WHERE partner_id = :partnerId AND created_at > now() - interval '1 day'`, { partnerId });
  if (n >= DAILY_UPLOADS) throw new AppError(429, "THEME_UPLOADS", "Muitas imagens enviadas hoje. Tente novamente amanhã.");
  const image = await storeImage(kind, bytes);
  try {
    await sequelize.query(`INSERT INTO app_theme_files (name, partner_id, kind, width, height, size) VALUES (:name, :partnerId, :kind, :width, :height, :size)`,
      { replacements: { ...image, partnerId, kind } });
  } catch (e) { await removeImage(image.name); throw e; }
  await audit({ actor, action: "revenda.app-theme.image", entityType: "partner", entityId: partnerId, metadata: { kind, size: image.size } }).catch(() => null);
  return { ...image, url: fileUrl(image.name) };
}

/** Só aceita imagens enviadas pela própria revenda e para aquele uso. */
async function assertOwnImages(partnerId, config, transaction) {
  for (const kind of ["logo", "background"]) {
    if (!config[kind]) continue;
    const [found] = await q(`SELECT 1 AS ok FROM app_theme_files WHERE name = :name AND partner_id = :partnerId AND kind = :kind`, { name: config[kind], partnerId, kind }, transaction);
    if (!found) throw new AppError(422, "THEME_IMAGE", "Imagem não encontrada. Envie a imagem novamente.");
  }
}

/**
 * Apaga as imagens enviadas há mais de um dia que nenhum tema usa (nem o atual, nem o anterior ainda restaurável). O dia de
 * espera protege quem enviou e ainda não salvou. Sem `partnerId`, vale para todas as revendas.
 */
async function sweep(partnerId = null) {
  const [gone] = await sequelize.query(`DELETE FROM app_theme_files f
    WHERE f.created_at < now() - interval '1 day' AND (CAST(:partnerId AS uuid) IS NULL OR f.partner_id = CAST(:partnerId AS uuid))
      AND NOT EXISTS (SELECT 1 FROM app_themes t WHERE t.partner_id = f.partner_id AND (
        f.name IN (t.config->>'logo', t.config->>'background')
        OR (${RESTORABLE} AND f.name IN (t.previous->>'logo', t.previous->>'background'))))
    RETURNING f.name`, { replacements: { partnerId } });
  for (const { name } of gone) await removeImage(name);
  return gone.length;
}

/** Limpeza diária: imagens sem uso de todas as revendas, temas anteriores vencidos e arquivos soltos na pasta. */
export async function cleanupThemes() {
  await sequelize.query(`UPDATE app_themes t SET previous = NULL, previous_at = NULL WHERE t.previous IS NOT NULL AND NOT (${RESTORABLE})`);
  const images = await sweep();
  // Revenda excluída leva os registros junto; o arquivo dela sobra na pasta.
  const known = new Set((await q("SELECT name FROM app_theme_files")).map((r) => r.name));
  return { images, loose: await removeLooseFiles(known) };
}

async function changed(partnerId) {
  // Só avisa; quem busca o tema é o app. O alcance (esta revenda e as de baixo) é o do canal dos aparelhos.
  broadcastDeviceHint({ topic: "theme", partnerId });
  await sweep(partnerId).catch((e) => console.warn("[app-theme] limpeza:", e.message));
  return themeSettings(partnerId);
}

export async function saveTheme(partnerId, config, actor) {
  const problem = colorProblem(config.colors);
  if (problem) throw new AppError(422, "THEME_COLORS", problem.message);
  await sequelize.transaction(async (transaction) => {
    await assertOwnImages(partnerId, config, transaction);
    await sequelize.query(`INSERT INTO app_themes (partner_id, config, version, enabled) VALUES (:partnerId, CAST(:config AS jsonb), 1, true)
      ON CONFLICT (partner_id) DO UPDATE SET config = EXCLUDED.config, version = app_themes.version + 1, enabled = true, updated_at = now(),
        previous = CASE WHEN app_themes.enabled AND app_themes.config <> EXCLUDED.config THEN app_themes.config ELSE app_themes.previous END,
        previous_at = CASE WHEN app_themes.enabled AND app_themes.config <> EXCLUDED.config THEN now() ELSE app_themes.previous_at END`,
    { replacements: { partnerId, config: JSON.stringify(config) }, transaction });
  });
  await audit({ actor, action: "revenda.app-theme.save", entityType: "partner", entityId: partnerId, metadata: { appName: config.appName } }).catch(() => null);
  return changed(partnerId);
}

/** Volta ao padrão (ou ao tema da revenda de cima, se houver). A versão continua subindo para os apps perceberem. */
export async function resetTheme(partnerId, actor) {
  await sequelize.query(`UPDATE app_themes SET enabled = false, previous = config, previous_at = now(), config = '{}'::jsonb, version = version + 1, updated_at = now() WHERE partner_id = :partnerId AND enabled`,
    { replacements: { partnerId } });
  await audit({ actor, action: "revenda.app-theme.reset", entityType: "partner", entityId: partnerId }).catch(() => null);
  return changed(partnerId);
}

/** Troca o tema atual pelo anterior. O atual vira o anterior: tocar de novo desfaz. */
export async function restoreTheme(partnerId, actor) {
  const [rows] = await sequelize.query(`UPDATE app_themes t SET config = t.previous, enabled = true, version = t.version + 1, updated_at = now(),
      previous = CASE WHEN t.enabled THEN t.config END, previous_at = CASE WHEN t.enabled THEN now() END
    WHERE t.partner_id = :partnerId AND t.previous IS NOT NULL AND ${RESTORABLE} RETURNING t.version`, { replacements: { partnerId } });
  if (!rows.length) throw new AppError(404, "THEME_PREVIOUS", "Não há tema anterior para restaurar. Ele fica guardado por 30 dias.");
  await audit({ actor, action: "revenda.app-theme.restore", entityType: "partner", entityId: partnerId }).catch(() => null);
  return changed(partnerId);
}
