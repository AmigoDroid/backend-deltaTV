"use strict";
/** Regras e preços próprios de cada rede do Revenda Pro (NULL = segue as regras da rede DeltaTV). Migração aditiva. */
module.exports = {
  async up(q) {
    await q.sequelize.query(`ALTER TABLE revenda_pro_networks ADD COLUMN settings jsonb;`);
  },
  async down(q) {
    await q.sequelize.query(`ALTER TABLE revenda_pro_networks DROP COLUMN settings;`);
  },
};
