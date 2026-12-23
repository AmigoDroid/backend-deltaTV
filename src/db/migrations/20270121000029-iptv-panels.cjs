"use strict";
/*
 * Painel IPTV vira um cadastro próprio da revenda, com vários DNS dentro (antes a configuração ficava escondida em cada DNS).
 * O acesso fica cifrado em config_enc. O que já estava salvo por DNS é levado para cá pelo próprio backend, na primeira vez que a
 * revenda abre a tela (iptv-panel.service.js → adoptLegacy); até lá continua valendo onde está.
 */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`
      CREATE TABLE IF NOT EXISTS iptv_panels (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
        name varchar(80) NOT NULL,
        type varchar(30) NOT NULL,
        config_enc text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS ix_iptv_panels_partner ON iptv_panels (partner_id);
      ALTER TABLE partner_providers ADD COLUMN IF NOT EXISTS panel_id uuid REFERENCES iptv_panels(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS ix_partner_providers_panel ON partner_providers (panel_id) WHERE panel_id IS NOT NULL;
    `);
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query(`
      DROP INDEX IF EXISTS ix_partner_providers_panel;
      ALTER TABLE partner_providers DROP COLUMN IF EXISTS panel_id;
      DROP TABLE IF EXISTS iptv_panels;
    `);
  },
};
