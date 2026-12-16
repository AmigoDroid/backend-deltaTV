"use strict";
/** InfinitePay como forma de recebimento das redes do Revenda Pro. Migração aditiva. */
module.exports = {
  async up(q) {
    await q.sequelize.query(`
      ALTER TABLE revenda_pro_networks DROP CONSTRAINT revenda_pro_networks_payment_method_check;
      ALTER TABLE revenda_pro_networks ADD CONSTRAINT revenda_pro_networks_payment_method_check
        CHECK (payment_method IN ('platform','pix_key','mercadopago','infinitepay'));
      ALTER TABLE revenda_pro_networks ADD COLUMN ip_handle varchar(40), ADD COLUMN ip_key_enc text;
      ALTER TABLE revenda_pro_orders DROP CONSTRAINT revenda_pro_orders_method_check;
      ALTER TABLE revenda_pro_orders ADD CONSTRAINT revenda_pro_orders_method_check CHECK (method IN ('pix_key','mercadopago','infinitepay'));
      ALTER TABLE revenda_pro_orders ADD COLUMN pay_url varchar(600), ADD COLUMN ip_handle varchar(40), ADD COLUMN ip_key_enc text;
    `);
  },
  async down(q) {
    await q.sequelize.query(`
      DELETE FROM revenda_pro_orders WHERE method='infinitepay' AND status<>'paid';
      ALTER TABLE revenda_pro_orders DROP COLUMN pay_url, DROP COLUMN ip_handle, DROP COLUMN ip_key_enc;
      ALTER TABLE revenda_pro_networks DROP COLUMN ip_handle, DROP COLUMN ip_key_enc;
    `);
  },
};
