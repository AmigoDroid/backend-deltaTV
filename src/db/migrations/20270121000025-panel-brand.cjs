"use strict";
/*
 * Marca do painel Revenda Pro (cada revenda deixa o painel com a cara dela):
 *  - panel_brand_name:  nome no topo do menu (no lugar de "DeltaTV");
 *  - panel_brand_color: cor de destaque, de uma paleta pronta (legível no tema claro e no escuro);
 *  - panel_brand_logo:  logo/imagem quadrada (JPEG em data URI, até ~120 KB) do menu e da tela inicial.
 * Quem não personalizou usa a marca da revenda de cima (se houver); senão, a do DeltaTV.
 */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`ALTER TABLE partners
      ADD COLUMN IF NOT EXISTS panel_brand_name varchar(40),
      ADD COLUMN IF NOT EXISTS panel_brand_color varchar(16),
      ADD COLUMN IF NOT EXISTS panel_brand_logo text,
      ADD COLUMN IF NOT EXISTS panel_brand_updated_at timestamptz;`);
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query(`ALTER TABLE partners DROP COLUMN IF EXISTS panel_brand_name,
      DROP COLUMN IF EXISTS panel_brand_color, DROP COLUMN IF EXISTS panel_brand_logo, DROP COLUMN IF EXISTS panel_brand_updated_at;`);
  },
};
