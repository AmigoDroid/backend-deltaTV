"use strict";
/** Mensalidade do Master principal: valor combinado por conta, novo tipo de pedido e de cobrança Pix. Migração aditiva. */
module.exports = {
  async up(q) {
    await q.sequelize.query(`
      ALTER TABLE partners ADD COLUMN panel_fee_cents integer;
      ALTER TABLE partners ADD CONSTRAINT ck_partner_panel_fee CHECK (panel_fee_cents BETWEEN 100 AND 1000000);
      ALTER TABLE revenda_pro_orders DROP CONSTRAINT revenda_pro_orders_kind_check;
      ALTER TABLE revenda_pro_orders ADD CONSTRAINT revenda_pro_orders_kind_check CHECK (kind IN ('credits','renewal','monthly'));
      ALTER TABLE pix_charges DROP CONSTRAINT IF EXISTS pix_charges_purpose_check;
      ALTER TABLE pix_charges DROP CONSTRAINT IF EXISTS pix_charges_purpose_values;
      ALTER TABLE pix_charges ADD CONSTRAINT pix_charges_purpose_check CHECK (
        (purpose = 'invoice' AND partner_id IS NOT NULL AND invoice_id IS NOT NULL AND months IS NULL AND quantity IS NULL)
        OR (purpose = 'stock' AND partner_id IS NOT NULL AND invoice_id IS NULL AND months IS NOT NULL AND quantity IS NOT NULL AND unit_price_cents IS NOT NULL)
        OR (purpose = 'license' AND partner_id IS NULL AND invoice_id IS NULL AND months IS NOT NULL AND quantity IS NULL AND unit_price_cents IS NOT NULL AND mac IS NOT NULL AND payer_email IS NOT NULL)
        OR (purpose IN ('credit','panel') AND partner_id IS NOT NULL AND invoice_id IS NULL AND months IS NULL AND quantity IS NOT NULL AND unit_price_cents IS NOT NULL)
      );
      ALTER TABLE pix_charges ADD CONSTRAINT pix_charges_purpose_values CHECK (purpose IN ('invoice','stock','license','credit','panel'));
    `);
  },
  async down(q) {
    // Falha de propósito se já houver mensalidade lançada: o histórico financeiro não é apagado.
    await q.sequelize.query(`
      ALTER TABLE pix_charges DROP CONSTRAINT IF EXISTS pix_charges_purpose_check;
      ALTER TABLE pix_charges DROP CONSTRAINT IF EXISTS pix_charges_purpose_values;
      ALTER TABLE pix_charges ADD CONSTRAINT pix_charges_purpose_check CHECK (
        (purpose = 'invoice' AND partner_id IS NOT NULL AND invoice_id IS NOT NULL AND months IS NULL AND quantity IS NULL)
        OR (purpose = 'stock' AND partner_id IS NOT NULL AND invoice_id IS NULL AND months IS NOT NULL AND quantity IS NOT NULL AND unit_price_cents IS NOT NULL)
        OR (purpose = 'license' AND partner_id IS NULL AND invoice_id IS NULL AND months IS NOT NULL AND quantity IS NULL AND unit_price_cents IS NOT NULL AND mac IS NOT NULL AND payer_email IS NOT NULL)
        OR (purpose IN ('credit') AND partner_id IS NOT NULL AND invoice_id IS NULL AND months IS NULL AND quantity IS NOT NULL AND unit_price_cents IS NOT NULL)
      );
      ALTER TABLE pix_charges ADD CONSTRAINT pix_charges_purpose_values CHECK (purpose IN ('invoice','stock','license','credit'));
      ALTER TABLE revenda_pro_orders DROP CONSTRAINT revenda_pro_orders_kind_check;
      ALTER TABLE revenda_pro_orders ADD CONSTRAINT revenda_pro_orders_kind_check CHECK (kind IN ('credits','renewal'));
      ALTER TABLE partners DROP COLUMN panel_fee_cents;
    `);
  },
};
