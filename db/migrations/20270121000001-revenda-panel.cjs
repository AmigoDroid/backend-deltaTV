"use strict";
/** Painel de Revenda (serviço por assinatura mensal). Migração ADITIVA: panel_plan NULL = conta que não é do painel. */
module.exports = {
  async up(q) {
    await q.sequelize.transaction(async (transaction) => {
      await q.sequelize.query(`
        ALTER TABLE partners ADD COLUMN panel_plan varchar(8);
        ALTER TABLE partners ADD CONSTRAINT ck_partner_panel_plan CHECK (panel_plan IS NULL OR panel_plan IN ('trial','paid'));
        ALTER TABLE partners ADD COLUMN panel_grace_days integer NOT NULL DEFAULT 0;
        ALTER TABLE partners ADD CONSTRAINT ck_partner_panel_grace CHECK (panel_grace_days BETWEEN 0 AND 27);
        CREATE INDEX idx_partners_panel ON partners(panel_plan, parent_partner_id) WHERE panel_plan IS NOT NULL;
        ALTER TABLE credit_ledger DROP CONSTRAINT credit_ledger_kind_check;
        ALTER TABLE credit_ledger ADD CONSTRAINT credit_ledger_kind_check
          CHECK(kind IN ('topup','purchase','adjust','network_buy','network_sale','commission_debit','commission_credit','panel_renewal','transfer_in','transfer_out'));
        CREATE TABLE revenda_credit_transfers (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          from_partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE RESTRICT,
          to_partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE RESTRICT,
          quantity integer NOT NULL CHECK (quantity > 0),
          idempotency_key uuid NOT NULL,
          actor_user_id uuid,
          created_at timestamptz NOT NULL DEFAULT now(),
          UNIQUE (from_partner_id, idempotency_key)
        );
      `, { transaction });
    });
  },
  async down() {
    throw new Error("Reversão automática desativada: há contratos e lançamentos financeiros do painel de revenda.");
  },
};
