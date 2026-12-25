"use strict";
/*
 * Tema dos aplicativos: guarda o tema anterior por 30 dias, para o botão "Restaurar tema anterior".
 * previous_at = quando ele deixou de ser usado (é dele que se contam os 30 dias).
 */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`ALTER TABLE app_themes
      ADD COLUMN IF NOT EXISTS previous jsonb,
      ADD COLUMN IF NOT EXISTS previous_at timestamptz;`);
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query("ALTER TABLE app_themes DROP COLUMN IF EXISTS previous, DROP COLUMN IF EXISTS previous_at;");
  },
};
