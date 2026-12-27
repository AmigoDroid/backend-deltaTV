"use strict";
/** Acesso do Sigma salvo a pedido da revenda (um por conta). Migração aditiva: só uma tabela nova.
 *  enc: endereço, usuário e senha cifrados com a ENCRYPTION_KEY, como em iptv_panels. A sessão do Sigma continua só no navegador. */
module.exports = {
  async up(q) {
    await q.sequelize.transaction((transaction) => q.sequelize.query(`
      CREATE TABLE sigma_accesses (
        partner_id uuid PRIMARY KEY REFERENCES partners(id) ON DELETE CASCADE,
        enc text NOT NULL, saved_by varchar(64), updated_at timestamptz NOT NULL DEFAULT now()
      );
    `, { transaction }));
  },
  async down(q) { await q.sequelize.query(`DROP TABLE IF EXISTS sigma_accesses;`); },
};
