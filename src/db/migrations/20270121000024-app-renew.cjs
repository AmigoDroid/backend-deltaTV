"use strict";
/*
 * Renovação pelo app (TV): o cliente renova o próprio pacote na tela da TV, com Pix na conta da revenda dona da TV.
 *  - partners.app_renew_*: ligado pelo admin/superadmin na rede de um Master principal (vale para a árvore toda).
 *    app_renew_fee_cents = valor por conta da árvore, somado à mensalidade do Master principal.
 *  - whatsapp_renewals ganha channel ('whatsapp' | 'app'), activation_id (TV que pediu) e qr_key (QR em PNG sem login).
 */
const UP = `
ALTER TABLE partners
  ADD COLUMN IF NOT EXISTS app_renew_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS app_renew_fee_cents integer,
  ADD COLUMN IF NOT EXISTS app_renew_changed_at timestamptz,
  ADD COLUMN IF NOT EXISTS app_renew_changed_by uuid;
ALTER TABLE whatsapp_renewals
  ADD COLUMN IF NOT EXISTS channel varchar(12) NOT NULL DEFAULT 'whatsapp',
  ADD COLUMN IF NOT EXISTS activation_id uuid,
  ADD COLUMN IF NOT EXISTS qr_key varchar(48);
CREATE INDEX IF NOT EXISTS ix_whatsapp_renewals_activation ON whatsapp_renewals (activation_id, created_at DESC) WHERE activation_id IS NOT NULL;
`;
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction((transaction) => queryInterface.sequelize.query(UP, { transaction }));
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query(`DROP INDEX IF EXISTS ix_whatsapp_renewals_activation;
      ALTER TABLE whatsapp_renewals DROP COLUMN IF EXISTS channel, DROP COLUMN IF EXISTS activation_id, DROP COLUMN IF EXISTS qr_key;
      ALTER TABLE partners DROP COLUMN IF EXISTS app_renew_enabled, DROP COLUMN IF EXISTS app_renew_fee_cents,
        DROP COLUMN IF EXISTS app_renew_changed_at, DROP COLUMN IF EXISTS app_renew_changed_by;`);
  },
};
