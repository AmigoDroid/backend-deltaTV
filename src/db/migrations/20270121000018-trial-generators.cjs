"use strict";
/*
 * Gerador de teste (Revenda Pro): o painel chama a API do painel IPTV (a mesma dos bots de WhatsApp),
 * recebe usuário/senha de teste e ativa a TV lida pelo QR code.
 *  - trial_generators: uma configuração por DNS da conta. URL/token ficam cifrados (config_enc).
 *  - trial_generations: histórico (limites por dia e por TV). Nunca guarda senha.
 */
const UP = `
CREATE TABLE trial_generators (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  provider_id uuid NOT NULL REFERENCES partner_providers(id) ON DELETE CASCADE,
  panel_type varchar(20) NOT NULL,
  config_enc text NOT NULL,
  hours integer NOT NULL DEFAULT 4,
  max_connections integer NOT NULL DEFAULT 1,
  daily_limit integer NOT NULL DEFAULT 20,
  cooldown_days integer NOT NULL DEFAULT 30,
  enabled boolean NOT NULL DEFAULT true,
  last_ok_at timestamptz,
  last_error varchar(300),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_trial_generators_panel CHECK (panel_type IN ('xui','xtream','chatbot','custom'))
);
CREATE UNIQUE INDEX ux_trial_generators_provider ON trial_generators (provider_id);
CREATE INDEX ix_trial_generators_partner ON trial_generators (partner_id);

CREATE TABLE trial_generations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  generator_id uuid REFERENCES trial_generators(id) ON DELETE SET NULL,
  provider_id uuid,
  mac varchar(17),
  username varchar(128),
  status varchar(12) NOT NULL,
  error varchar(300),
  activation_id uuid,
  is_check boolean NOT NULL DEFAULT false,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_trial_generations_partner ON trial_generations (partner_id, created_at DESC);
CREATE INDEX ix_trial_generations_mac ON trial_generations (partner_id, mac, created_at DESC);
`;
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction((transaction) => queryInterface.sequelize.query(UP, { transaction }));
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query("DROP TABLE IF EXISTS trial_generations; DROP TABLE IF EXISTS trial_generators;");
  },
};
