"use strict";
/** Preço do crédito combinado com uma conta do Revenda Pro (NULL = valor padrão do painel). Migração aditiva. */
module.exports = {
  async up(q) {
    await q.sequelize.query(`
      ALTER TABLE partners ADD COLUMN panel_price_cents integer;
      ALTER TABLE partners ADD CONSTRAINT ck_partner_panel_price CHECK (panel_price_cents BETWEEN 100 AND 1000000);
    `);
  },
  async down(q) {
    await q.sequelize.query(`ALTER TABLE partners DROP COLUMN panel_price_cents;`);
  },
};
