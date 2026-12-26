import { sequelize } from "../../db/models/index.js";
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";

/*
 * Marca do painel Revenda Pro. A logo fica no banco (JPEG pequeno, já reduzido no navegador) e é servida por uma
 * rota pública com versão no endereço (cache longo no navegador). A marca vale para a revenda e para a rede abaixo
 * dela, até alguém de baixo personalizar a própria.
 */
export const BRAND_COLORS = ["roxo", "azul", "ciano", "verde", "laranja", "vermelho", "rosa", "dourado"];
const MAX_LOGO = 160_000; // caracteres do data URI (~118 KB de imagem)
const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: "SELECT" });
export const logoPath = (id, at) => `/api/v1/revenda-pro/brand/${id}/logo?v=${at ? new Date(at).getTime().toString(36) : "0"}`;

/** Marca que o painel desta revenda mostra: cada item (nome, cor, logo) é o próprio ou o da revenda de cima mais próxima. */
export async function effectiveBrand(partnerId) {
  const rows = await q(`WITH RECURSIVE up AS (
      SELECT id, parent_partner_id, 0 AS depth FROM partners WHERE id = :partnerId
      UNION ALL SELECT p.id, p.parent_partner_id, up.depth + 1 FROM partners p JOIN up ON p.id = up.parent_partner_id WHERE up.depth < 12)
    SELECT p.id, p.name AS "partnerName", p.panel_brand_name AS name, p.panel_brand_color AS color,
      (p.panel_brand_logo IS NOT NULL) AS "hasLogo", p.panel_brand_updated_at AS "updatedAt", up.depth
    FROM up JOIN partners p ON p.id = up.id
    WHERE p.panel_brand_name IS NOT NULL OR p.panel_brand_color IS NOT NULL OR p.panel_brand_logo IS NOT NULL
    ORDER BY up.depth`, { partnerId });
  if (!rows.length) return null;
  const name = rows.find((r) => r.name), color = rows.find((r) => r.color), logo = rows.find((r) => r.hasLogo);
  const upline = rows.find((r) => r.depth > 0);
  return { name: name?.name || null, color: color?.color || null, logoUrl: logo ? logoPath(logo.id, logo.updatedAt) : null,
    from: rows[0].depth === 0 ? "own" : "upline", fromName: upline ? upline.partnerName : null };
}

export async function brandSettings(partnerId) {
  const [own] = await q(`SELECT panel_brand_name AS name, panel_brand_color AS color, (panel_brand_logo IS NOT NULL) AS "hasLogo",
      panel_brand_updated_at AS "updatedAt" FROM partners WHERE id = :partnerId`, { partnerId });
  return {
    own: { name: own?.name || null, color: own?.color || null, logoUrl: own?.hasLogo ? logoPath(partnerId, own.updatedAt) : null },
    effective: await effectiveBrand(partnerId), colors: BRAND_COLORS,
  };
}

/** Salva o que veio (undefined = não mexe; null = volta ao padrão). */
export async function saveBrand(partnerId, { name, color, logo }, actor) {
  const set = [];
  const repl = { partnerId };
  if (name !== undefined) { set.push("panel_brand_name = :name"); repl.name = name ? String(name).trim().slice(0, 40) || null : null; }
  if (color !== undefined) {
    if (color !== null && !BRAND_COLORS.includes(color)) throw new AppError(422, "BRAND_COLOR", "Escolha uma das cores da paleta.");
    set.push("panel_brand_color = :color"); repl.color = color;
  }
  if (logo !== undefined) {
    if (logo !== null && (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(logo) || logo.length > MAX_LOGO))
      throw new AppError(422, "BRAND_LOGO", "Imagem inválida ou grande demais. Escolha outra (JPG, PNG ou WebP).");
    set.push("panel_brand_logo = :logo"); repl.logo = logo;
  }
  if (set.length) {
    await sequelize.query(`UPDATE partners SET ${set.join(", ")}, panel_brand_updated_at = now() WHERE id = :partnerId`, { replacements: repl });
    await audit({ actor, action: "revenda.brand.update", entityType: "partner", entityId: partnerId,
      metadata: { name: repl.name ?? undefined, color: repl.color ?? undefined, logo: logo === undefined ? undefined : logo ? "nova" : "removida" } }).catch(() => null);
  }
  return brandSettings(partnerId);
}

/** Imagem pública da logo (não é segredo: aparece no painel de quem está na rede). */
export async function brandLogo(partnerId) {
  const [r] = await q(`SELECT panel_brand_logo AS logo FROM partners WHERE id = :partnerId AND status <> 'deleted'`, { partnerId });
  const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(r?.logo || "");
  return m ? { type: m[1], body: Buffer.from(m[2], "base64") } : null;
}
