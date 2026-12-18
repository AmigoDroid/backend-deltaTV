"use strict";
/** "Conta própria" do dono da plataforma no Revenda Pro: sem mensalidade nem créditos, e a rede dela paga pela DeltaTV. Migração aditiva. */
module.exports = {
  async up(q) {
    await q.sequelize.query(`ALTER TABLE partners ADD COLUMN IF NOT EXISTS revenda_house boolean NOT NULL DEFAULT false;`);
  },
  async down(q) {
    await q.sequelize.query(`ALTER TABLE partners DROP COLUMN IF EXISTS revenda_house;`);
  },
};
