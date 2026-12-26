"use strict";
/*
 * Vendas dos Admins e a parte da DeltaTV.
 *  - admin_share_rules: histórico das regras (porcentagem ou valor fixo por venda). Vale a mais nova cuja vigência já começou na data da venda.
 *  - admin_sales: cada venda, com a parte da DeltaTV já calculada. As automáticas vêm do Revenda Pro e das cobranças da rede.
 * percent: value em centésimos de por cento (1050 = 10,5%). fixed: value em centavos por venda.
 */
module.exports = {
  async up(q) {
    await q.sequelize.transaction((transaction) => q.sequelize.query(`
      CREATE TABLE admin_share_rules (
        id bigserial PRIMARY KEY,
        admin_user_id uuid NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
        kind varchar(8) NOT NULL CHECK (kind IN ('percent','fixed','none')),
        value integer NOT NULL DEFAULT 0 CHECK (value >= 0),
        effective_from timestamptz NOT NULL,
        actor_name varchar(160),
        created_at timestamptz NOT NULL DEFAULT now(),
        CHECK (kind <> 'percent' OR value <= 10000)
      );
      CREATE INDEX ix_admin_share_rules ON admin_share_rules (admin_user_id, id DESC);

      CREATE TABLE admin_sales (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        admin_user_id uuid REFERENCES admin_users(id) ON DELETE SET NULL,
        admin_name varchar(160) NOT NULL,
        source varchar(12) NOT NULL CHECK (source IN ('revenda_pro','network','manual')),
        source_id uuid NOT NULL,
        customer varchar(160),
        description varchar(200),
        amount_cents bigint NOT NULL CHECK (amount_cents > 0),
        sold_at timestamptz NOT NULL,
        share_kind varchar(8) NOT NULL DEFAULT 'none' CHECK (share_kind IN ('percent','fixed','none')),
        share_value integer NOT NULL DEFAULT 0,
        share_cents bigint NOT NULL DEFAULT 0 CHECK (share_cents >= 0 AND share_cents <= amount_cents),
        status varchar(10) NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled')),
        cancel_reason varchar(300),
        cancelled_by varchar(160),
        cancelled_at timestamptz,
        created_by varchar(160),
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (source, source_id)
      );
      CREATE INDEX ix_admin_sales_admin ON admin_sales (admin_user_id, sold_at DESC);
      CREATE INDEX ix_admin_sales_sold ON admin_sales (sold_at DESC);
    `, { transaction }));
  },
  async down(q) {
    const [[{ n }]] = await q.sequelize.query("SELECT count(*)::int AS n FROM admin_sales WHERE source = 'manual'");
    if (n) throw new Error("down recusado: existem vendas lançadas à mão. Exporte antes de reverter.");
    await q.sequelize.query("DROP TABLE IF EXISTS admin_sales; DROP TABLE IF EXISTS admin_share_rules;");
  },
};
