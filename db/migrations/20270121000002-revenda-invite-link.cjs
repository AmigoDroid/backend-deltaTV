"use strict";
/** Link de convite permanente de cada Revenda Master (Painel de Revenda). Migração aditiva. */
module.exports = {
  async up(q) {
    await q.sequelize.query(`
      ALTER TABLE partners ADD COLUMN panel_invite_token varchar(64);
      CREATE UNIQUE INDEX uq_partners_panel_invite ON partners(panel_invite_token) WHERE panel_invite_token IS NOT NULL;
    `);
  },
  async down(q) {
    await q.sequelize.query(`DROP INDEX uq_partners_panel_invite; ALTER TABLE partners DROP COLUMN panel_invite_token;`);
  },
};
