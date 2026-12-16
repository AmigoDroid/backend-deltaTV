"use strict";
// Novo tipo de lançamento de crédito: renovação do painel de uma revenda direta (1 crédito = 1 mês).
module.exports = {
  async up(q) {
    await q.sequelize.transaction(async (transaction) => {
      await q.sequelize.query(`
        ALTER TABLE credit_ledger DROP CONSTRAINT credit_ledger_kind_check;
        ALTER TABLE credit_ledger ADD CONSTRAINT credit_ledger_kind_check
          CHECK(kind IN ('topup','purchase','adjust','network_buy','network_sale','commission_debit','commission_credit','panel_renewal'));
        CREATE TABLE reseller_panel_renewals (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          parent_partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE RESTRICT,
          child_partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE RESTRICT,
          months integer NOT NULL CHECK(months BETWEEN 1 AND 36),
          ends_at timestamptz NOT NULL,
          idempotency_key uuid NOT NULL,
          actor_user_id uuid,
          created_at timestamptz NOT NULL DEFAULT now(),
          UNIQUE(parent_partner_id, idempotency_key)
        );
        CREATE INDEX idx_panel_renewals_child ON reseller_panel_renewals(child_partner_id, created_at DESC);
      `, { transaction });
    });
  },
  async down() {
    throw new Error("Reversão automática desativada: o extrato de créditos pode conter lançamentos panel_renewal.");
  },
};
