"use strict";
/*
 * Identidade estável das TVs no MSX. O app guarda o ID do aparelho no navegador da TV (localStorage + cookie), mas algumas
 * TVs/versões do MSX apagam o armazenamento ou abrem a página ora por http, ora por https (armazenamentos diferentes):
 * cada abertura virava um MAC novo. O servidor lembra a "impressão" da TV (IP público + navegador + tela + fuso + idioma)
 * e devolve o MESMO ID quando a TV volta sem nada guardado. Só TVs que NÃO guardam nada (persistent=false) são recuperadas
 * assim: uma TV gêmea (mesmo modelo, mesma casa) que guarda o próprio ID nunca é "emprestada" para outra.
 */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`CREATE TABLE IF NOT EXISTS msx_identities (
      id varchar(64) PRIMARY KEY,
      fp_hash char(64) NOT NULL,
      ua_hash char(64) NOT NULL,
      tv varchar(10),
      last_ip varchar(64),
      persistent boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      last_seen_at timestamptz NOT NULL DEFAULT now());
      CREATE INDEX IF NOT EXISTS msx_identities_fp_idx ON msx_identities (fp_hash, last_seen_at DESC);`);
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query("DROP TABLE IF EXISTS msx_identities;");
  },
};
