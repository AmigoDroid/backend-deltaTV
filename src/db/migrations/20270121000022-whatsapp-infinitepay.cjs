"use strict";
/*
 * Renovação pelo WhatsApp: InfinitePay como segunda forma de receber (Checkout Integrado).
 *  - whatsapp_bots.ip_key_enc: API Key do Checkout InfinitePay (opcional, começa com inchk_), criptografada.
 *    A InfiniteTag (handle) não é segredo e fica em settings.renew.ipHandle.
 *  - whatsapp_renewals: provider (mercadopago | infinitepay), pay_url (link do checkout) e os identificadores que a
 *    InfinitePay manda no aviso de pagamento (slug e transaction_nsu), usados para conferir o pagamento na API dela.
 */
const UP = `
ALTER TABLE whatsapp_bots ADD COLUMN IF NOT EXISTS ip_key_enc text;
ALTER TABLE whatsapp_renewals ADD COLUMN IF NOT EXISTS provider varchar(16) NOT NULL DEFAULT 'mercadopago',
  ADD COLUMN IF NOT EXISTS pay_url text, ADD COLUMN IF NOT EXISTS ip_slug varchar(120), ADD COLUMN IF NOT EXISTS ip_transaction_nsu varchar(120);
`;
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction((transaction) => queryInterface.sequelize.query(UP, { transaction }));
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query(`ALTER TABLE whatsapp_bots DROP COLUMN IF EXISTS ip_key_enc;
      ALTER TABLE whatsapp_renewals DROP COLUMN IF EXISTS provider, DROP COLUMN IF EXISTS pay_url, DROP COLUMN IF EXISTS ip_slug, DROP COLUMN IF EXISTS ip_transaction_nsu;`);
  },
};
