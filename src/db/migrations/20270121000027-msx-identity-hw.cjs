"use strict";
/*
 * Identidade da TV pelo próprio MSX: o plugin de interação lê do MSX o MAC real / ID do sistema da TV e manda um hash
 * dele (hw_id). Cada hw_id aponta para UM ID de aparelho (e, portanto, um MAC virtual único e fixo).
 * A recuperação antiga por IP + navegador deixa de ser usada (IP de provedor com CGNAT é dividido por muitas casas).
 */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`ALTER TABLE msx_identities ADD COLUMN IF NOT EXISTS hw_id varchar(80);
      ALTER TABLE msx_identities ADD COLUMN IF NOT EXISTS hw_source varchar(8);
      CREATE UNIQUE INDEX IF NOT EXISTS msx_identities_hw_uq ON msx_identities (hw_id) WHERE hw_id IS NOT NULL;`);
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query(`DROP INDEX IF EXISTS msx_identities_hw_uq;
      ALTER TABLE msx_identities DROP COLUMN IF EXISTS hw_id, DROP COLUMN IF EXISTS hw_source;`);
  },
};
