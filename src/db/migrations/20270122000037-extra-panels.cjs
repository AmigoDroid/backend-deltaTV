"use strict";
/** Painel IPTV extra pago por mês. Migração aditiva: os painéis que já existem continuam funcionando.
 *  iptv_panels.extra_paid_until: até quando o painel extra está pago; extra_pending: criado e ainda não pago.
 *  panel_id / panel_until nas cobranças: qual painel foi pago e até quando, como mostrado a quem pagou. */
module.exports = {
  async up(q) {
    await q.sequelize.transaction((transaction) => q.sequelize.query(`
      ALTER TABLE iptv_panels ADD COLUMN extra_paid_until timestamptz, ADD COLUMN extra_pending boolean NOT NULL DEFAULT false;
      ALTER TABLE revenda_pro_orders ADD COLUMN panel_id uuid, ADD COLUMN panel_until timestamptz, ALTER COLUMN kind TYPE varchar(20);
      ALTER TABLE revenda_pro_orders DROP CONSTRAINT revenda_pro_orders_kind_check;
      ALTER TABLE revenda_pro_orders ADD CONSTRAINT revenda_pro_orders_kind_check CHECK (kind IN ('credits','renewal','monthly','panel_extra'));
      ALTER TABLE pix_charges ADD COLUMN panel_id uuid, ADD COLUMN panel_until timestamptz;
      ALTER TABLE pix_charges DROP CONSTRAINT IF EXISTS pix_charges_purpose_check;
      ALTER TABLE pix_charges DROP CONSTRAINT IF EXISTS pix_charges_purpose_values;
      ALTER TABLE pix_charges ADD CONSTRAINT pix_charges_purpose_check CHECK (
        (purpose = 'invoice' AND partner_id IS NOT NULL AND invoice_id IS NOT NULL AND months IS NULL AND quantity IS NULL)
        OR (purpose = 'stock' AND partner_id IS NOT NULL AND invoice_id IS NULL AND months IS NOT NULL AND quantity IS NOT NULL AND unit_price_cents IS NOT NULL)
        OR (purpose = 'license' AND partner_id IS NULL AND invoice_id IS NULL AND months IS NOT NULL AND quantity IS NULL AND unit_price_cents IS NOT NULL AND mac IS NOT NULL AND payer_email IS NOT NULL)
        OR (purpose IN ('credit','panel') AND partner_id IS NOT NULL AND invoice_id IS NULL AND months IS NULL AND quantity IS NOT NULL AND unit_price_cents IS NOT NULL)
        OR (purpose = 'extra' AND partner_id IS NOT NULL AND invoice_id IS NULL AND months IS NULL AND quantity IS NOT NULL AND unit_price_cents IS NOT NULL AND panel_id IS NOT NULL)
      );
      ALTER TABLE pix_charges ADD CONSTRAINT pix_charges_purpose_values CHECK (purpose IN ('invoice','stock','license','credit','panel','extra'));
    `, { transaction }));
  },
  async down(q) {
    // Falha de propósito se já houver painel extra pago: o histórico financeiro não é apagado.
    await q.sequelize.transaction((transaction) => q.sequelize.query(`
      ALTER TABLE pix_charges DROP CONSTRAINT IF EXISTS pix_charges_purpose_check;
      ALTER TABLE pix_charges DROP CONSTRAINT IF EXISTS pix_charges_purpose_values;
      ALTER TABLE pix_charges ADD CONSTRAINT pix_charges_purpose_check CHECK (
        (purpose = 'invoice' AND partner_id IS NOT NULL AND invoice_id IS NOT NULL AND months IS NULL AND quantity IS NULL)
        OR (purpose = 'stock' AND partner_id IS NOT NULL AND invoice_id IS NULL AND months IS NOT NULL AND quantity IS NOT NULL AND unit_price_cents IS NOT NULL)
        OR (purpose = 'license' AND partner_id IS NULL AND invoice_id IS NULL AND months IS NOT NULL AND quantity IS NULL AND unit_price_cents IS NOT NULL AND mac IS NOT NULL AND payer_email IS NOT NULL)
        OR (purpose IN ('credit','panel') AND partner_id IS NOT NULL AND invoice_id IS NULL AND months IS NULL AND quantity IS NOT NULL AND unit_price_cents IS NOT NULL)
      );
      ALTER TABLE pix_charges ADD CONSTRAINT pix_charges_purpose_values CHECK (purpose IN ('invoice','stock','license','credit','panel'));
      ALTER TABLE pix_charges DROP COLUMN panel_id, DROP COLUMN panel_until;
      ALTER TABLE revenda_pro_orders DROP CONSTRAINT revenda_pro_orders_kind_check;
      ALTER TABLE revenda_pro_orders ADD CONSTRAINT revenda_pro_orders_kind_check CHECK (kind IN ('credits','renewal','monthly'));
      ALTER TABLE revenda_pro_orders DROP COLUMN panel_id, DROP COLUMN panel_until, ALTER COLUMN kind TYPE varchar(10);
      ALTER TABLE iptv_panels DROP COLUMN extra_paid_until, DROP COLUMN extra_pending;
    `, { transaction }));
  },
};
