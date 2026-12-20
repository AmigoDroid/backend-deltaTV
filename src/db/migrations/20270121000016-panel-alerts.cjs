"use strict";
/*
 * Avisos automáticos do painel (sino): pagamentos, créditos, renovações, chamados, convites e vencimento.
 *  - Um aviso por revenda (partner_id). link = tela do painel a abrir ao tocar (ex.: #/creditos).
 *  - dedupe_key evita repetir o mesmo aviso (ex.: "vence em 3 dias" do mesmo vencimento).
 *  - Os comunicados do Superadmin continuam em partner_notifications; o sino mostra os dois juntos.
 */
const UP = `
CREATE TABLE panel_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  kind varchar(32) NOT NULL,
  title varchar(140) NOT NULL,
  message text NOT NULL,
  severity varchar(16) NOT NULL DEFAULT 'info',
  link varchar(200),
  dedupe_key varchar(160),
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_panel_alerts_severity CHECK (severity IN ('info','success','important','warning'))
);
CREATE INDEX ix_panel_alerts_partner ON panel_alerts (partner_id, created_at DESC);
CREATE INDEX ix_panel_alerts_unread ON panel_alerts (partner_id) WHERE read_at IS NULL;
CREATE UNIQUE INDEX ux_panel_alerts_dedupe ON panel_alerts (partner_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
`;
const DOWN = `DROP TABLE IF EXISTS panel_alerts;`;
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction((transaction) => queryInterface.sequelize.query(UP, { transaction }));
  },
  async down(queryInterface) {
    await queryInterface.sequelize.transaction((transaction) => queryInterface.sequelize.query(DOWN, { transaction }));
  },
};
