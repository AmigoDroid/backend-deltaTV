"use strict";
/*
 * "Personalizar Sistema" (Revenda Pro): tema dos aplicativos (nome, logo, imagem de fundo, cores e efeitos).
 *  - app_themes:      um tema por revenda. `version` sobe a cada gravação e é o que os apps comparam para saber se mudou;
 *                     nunca volta para trás (a linha fica, com enabled = false, quando a revenda volta ao padrão).
 *  - app_theme_files: imagens enviadas (o arquivo fica em disco, em APP_THEME_DIR).
 */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`
      CREATE TABLE IF NOT EXISTS app_themes (
        partner_id uuid PRIMARY KEY REFERENCES partners(id) ON DELETE CASCADE,
        config jsonb NOT NULL DEFAULT '{}'::jsonb,
        version integer NOT NULL DEFAULT 0,
        enabled boolean NOT NULL DEFAULT false,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS app_theme_files (
        name varchar(40) PRIMARY KEY,
        partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
        kind varchar(16) NOT NULL,
        width integer NOT NULL,
        height integer NOT NULL,
        size integer NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS ix_app_theme_files_partner ON app_theme_files (partner_id, created_at);
    `);
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query("DROP TABLE IF EXISTS app_theme_files; DROP TABLE IF EXISTS app_themes;");
  },
};
