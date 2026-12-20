"use strict";
/*
 * Chatbot de WhatsApp do Revenda Pro (Evolution API, conexão por QR code).
 *  - whatsapp_bots: um número por conta (instância na Evolution API), estado da conexão e textos do menu.
 *  - whatsapp_chats: estado de cada conversa (bot pausado quando o cliente pede atendente ou o revendedor responde).
 *  - trial_generations ganha phone/source: testes gerados pelo WhatsApp contam nos mesmos limites.
 */
const UP = `
CREATE TABLE whatsapp_bots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  instance_name varchar(64) NOT NULL,
  webhook_secret varchar(64) NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'disconnected',
  phone varchar(30),
  profile_name varchar(120),
  enabled boolean NOT NULL DEFAULT true,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_event_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ux_whatsapp_bots_partner ON whatsapp_bots (partner_id);
CREATE UNIQUE INDEX ux_whatsapp_bots_instance ON whatsapp_bots (instance_name);

CREATE TABLE whatsapp_chats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bot_id uuid NOT NULL REFERENCES whatsapp_bots(id) ON DELETE CASCADE,
  jid varchar(80) NOT NULL,
  phone varchar(30),
  name varchar(120),
  paused_until timestamptz,
  wants_attendant_at timestamptz,
  last_menu_at timestamptz,
  last_in_at timestamptz,
  messages integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ux_whatsapp_chats_jid ON whatsapp_chats (bot_id, jid);

ALTER TABLE trial_generations ADD COLUMN IF NOT EXISTS phone varchar(30), ADD COLUMN IF NOT EXISTS source varchar(12) NOT NULL DEFAULT 'qr';
CREATE INDEX IF NOT EXISTS ix_trial_generations_phone ON trial_generations (partner_id, phone, created_at DESC) WHERE phone IS NOT NULL;
`;
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction((transaction) => queryInterface.sequelize.query(UP, { transaction }));
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query(`DROP TABLE IF EXISTS whatsapp_chats; DROP TABLE IF EXISTS whatsapp_bots;
      ALTER TABLE trial_generations DROP COLUMN IF EXISTS phone, DROP COLUMN IF EXISTS source;`);
  },
};
