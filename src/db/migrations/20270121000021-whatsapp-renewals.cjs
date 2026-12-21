"use strict";
/*
 * Renovação pelo WhatsApp (Revenda Pro).
 *  - whatsapp_renewals: cada pedido de renovação (cliente, período, valor, Pix na conta Mercado Pago da revenda,
 *    situação do pagamento e da linha no painel IPTV).
 *  - whatsapp_chats ganha flow/flow_data/flow_at: em que passo da conversa o cliente está (escolher TV, escolher plano…).
 *  - whatsapp_bots ganha mp_token_enc: Access Token do Mercado Pago da revenda (criptografado; nunca volta para o navegador).
 *  - reseller_clients ganha renew_reminded_for: vencimento para o qual o lembrete já foi enviado (no máximo 1 por vencimento).
 */
const UP = `
CREATE TABLE whatsapp_renewals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  bot_id uuid REFERENCES whatsapp_bots(id) ON DELETE SET NULL,
  chat_id uuid REFERENCES whatsapp_chats(id) ON DELETE SET NULL,
  client_id uuid REFERENCES reseller_clients(id) ON DELETE SET NULL,
  jid varchar(80),
  phone varchar(30),
  mac varchar(32),
  client_name varchar(120),
  months integer NOT NULL,
  amount_cents integer NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'pending',
  webhook_secret varchar(64) NOT NULL,
  mp_payment_id varchar(40),
  qr_code text,
  expires_at timestamptz,
  paid_at timestamptz,
  renewed_until date,
  line_status varchar(16),
  line_error text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_whatsapp_renewals_partner ON whatsapp_renewals (partner_id, created_at DESC);
CREATE INDEX ix_whatsapp_renewals_pending ON whatsapp_renewals (status, created_at) WHERE status = 'pending';

ALTER TABLE whatsapp_chats ADD COLUMN IF NOT EXISTS flow varchar(24), ADD COLUMN IF NOT EXISTS flow_data jsonb, ADD COLUMN IF NOT EXISTS flow_at timestamptz;
ALTER TABLE whatsapp_bots ADD COLUMN IF NOT EXISTS mp_token_enc text;
ALTER TABLE reseller_clients ADD COLUMN IF NOT EXISTS renew_reminded_for date;
`;
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction((transaction) => queryInterface.sequelize.query(UP, { transaction }));
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query(`DROP TABLE IF EXISTS whatsapp_renewals;
      ALTER TABLE whatsapp_chats DROP COLUMN IF EXISTS flow, DROP COLUMN IF EXISTS flow_data, DROP COLUMN IF EXISTS flow_at;
      ALTER TABLE whatsapp_bots DROP COLUMN IF EXISTS mp_token_enc;
      ALTER TABLE reseller_clients DROP COLUMN IF EXISTS renew_reminded_for;`);
  },
};
