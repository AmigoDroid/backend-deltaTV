"use strict";
/** Cada conta paga quem está logo acima: o pedido guarda o vendedor (NULL = o admin/DeltaTV da rede). Migração aditiva. */
module.exports = {
  async up(q) {
    await q.sequelize.query(`
      ALTER TABLE revenda_pro_orders ADD COLUMN seller_partner_id uuid REFERENCES partners(id),
        ADD COLUMN kind varchar(8) NOT NULL DEFAULT 'credits' CHECK (kind IN ('credits','renewal'));
      ALTER TABLE revenda_pro_orders DROP CONSTRAINT revenda_pro_orders_status_check;
      ALTER TABLE revenda_pro_orders ADD CONSTRAINT revenda_pro_orders_status_check
        CHECK (status IN ('pending','claimed','waiting','paid','rejected','cancelled','expired'));
      CREATE INDEX idx_revenda_pro_orders_seller ON revenda_pro_orders(seller_partner_id, status, created_at DESC) WHERE seller_partner_id IS NOT NULL;
    `);
  },
  async down(q) {
    await q.sequelize.query(`
      DELETE FROM revenda_pro_orders WHERE seller_partner_id IS NOT NULL AND status NOT IN ('paid','waiting');
      DROP INDEX idx_revenda_pro_orders_seller;
      ALTER TABLE revenda_pro_orders DROP COLUMN seller_partner_id, DROP COLUMN kind;
    `);
  },
};
