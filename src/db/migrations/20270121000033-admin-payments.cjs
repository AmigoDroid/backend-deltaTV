"use strict";
/*
 * Pagamentos dos Admins à DeltaTV: o Admin escolhe o valor, o sistema gera o Pix (QR Code e copia e cola).
 *  - admin_payments: cada Pix gerado e o estado atual dele.
 *  - admin_payment_events: extrato. Uma linha por acontecimento (gerado, pago, expirado, devolvido...); só recebe inserções.
 * O histórico financeiro sobrevive à exclusão da conta: nome e e-mail ficam copiados e o vínculo vira NULL.
 */
module.exports = {
  async up(q) {
    await q.sequelize.transaction((transaction) => q.sequelize.query(`
      CREATE TABLE admin_payments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        admin_user_id uuid REFERENCES admin_users(id) ON DELETE SET NULL,
        admin_name varchar(160) NOT NULL,
        admin_email varchar(200),
        amount_cents integer NOT NULL CHECK (amount_cents > 0),
        note varchar(140),
        status varchar(12) NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending','paid','expired','failed','review','refunded')),
        provider varchar(30) NOT NULL,
        provider_ref varchar(120),
        qr_code text,
        qr_code_base64 text,
        expires_at timestamptz NOT NULL,
        paid_at timestamptz,
        paid_amount_cents integer,
        error varchar(500),
        last_checked_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CHECK (status <> 'paid' OR (paid_at IS NOT NULL AND paid_amount_cents IS NOT NULL))
      );
      CREATE UNIQUE INDEX ux_admin_payments_ref ON admin_payments (provider, provider_ref) WHERE provider_ref IS NOT NULL;
      CREATE INDEX ix_admin_payments_admin ON admin_payments (admin_user_id, created_at DESC);
      CREATE INDEX ix_admin_payments_created ON admin_payments (created_at DESC);
      CREATE INDEX ix_admin_payments_check ON admin_payments (status, last_checked_at);

      CREATE TABLE admin_payment_events (
        id bigserial PRIMARY KEY,
        payment_id uuid NOT NULL REFERENCES admin_payments(id) ON DELETE RESTRICT,
        kind varchar(12) NOT NULL CHECK (kind IN ('created','paid','expired','failed','review','resolved','refunded')),
        amount_cents integer NOT NULL,
        detail varchar(500),
        actor_name varchar(160),
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX ix_admin_payment_events_payment ON admin_payment_events (payment_id, id);
      CREATE INDEX ix_admin_payment_events_created ON admin_payment_events (created_at DESC);
      -- O mesmo Pix nunca entra duas vezes como pago nem como devolvido.
      CREATE UNIQUE INDEX ux_admin_payment_events_once ON admin_payment_events (payment_id, kind) WHERE kind IN ('created','paid','refunded');
    `, { transaction }));
  },
  async down(q) {
    const [[{ n }]] = await q.sequelize.query("SELECT count(*)::int AS n FROM admin_payments WHERE status IN ('paid','review','refunded')");
    if (n) throw new Error("down recusado: existem pagamentos de Admins registrados. Exporte antes de reverter.");
    await q.sequelize.query("DROP TABLE IF EXISTS admin_payment_events; DROP TABLE IF EXISTS admin_payments;");
  },
};
