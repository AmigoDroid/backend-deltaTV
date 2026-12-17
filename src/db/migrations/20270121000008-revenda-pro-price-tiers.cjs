"use strict";
/** Tabela de preço por quantidade combinada com uma conta (NULL = tabela padrão do painel). Migração aditiva. */
module.exports = {
  async up(q) {
    await q.sequelize.query(`ALTER TABLE partners ADD COLUMN panel_price_tiers jsonb;`);
  },
  async down(q) {
    await q.sequelize.query(`ALTER TABLE partners DROP COLUMN panel_price_tiers;`);
  },
};
