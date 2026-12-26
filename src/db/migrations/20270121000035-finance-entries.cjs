"use strict";
/*
 * Livro financeiro: uma linha por pagamento recebido em qualquer parte do sistema (Pix, pedidos do Revenda Pro, cobranças
 * da rede, pagamentos dos Admins, vendas por fora...). É copiado dos registros originais e NÃO some se a conta for apagada
 * de vez, para o histórico mês a mês nunca mudar. Por isso não tem chave estrangeira: guarda os nomes da época.
 *   layer: quem recebeu (deltatv | admin | reseller). admin_id: rede em que o pagamento aconteceu (nulo = rede DeltaTV).
 */
module.exports = {
  async up(q) {
    await q.sequelize.transaction((transaction) => q.sequelize.query(`
      CREATE TABLE finance_entries (
        source varchar(20) NOT NULL,
        source_id uuid NOT NULL,
        layer varchar(8) NOT NULL CHECK (layer IN ('deltatv','admin','reseller')),
        admin_id uuid,
        receiver_partner_id uuid,
        receiver_name varchar(160) NOT NULL,
        payer_admin_id uuid,
        payer_partner_id uuid,
        payer_name varchar(160) NOT NULL,
        payer_email varchar(200),
        category varchar(20) NOT NULL,
        description varchar(200),
        credits integer NOT NULL DEFAULT 0,
        quantity integer NOT NULL DEFAULT 1,
        amount_cents bigint NOT NULL,
        method varchar(30) NOT NULL,
        reference varchar(160),
        confirmed_by varchar(160),
        status varchar(10) NOT NULL CHECK (status IN ('paid','refunded','void')),
        paid_at timestamptz NOT NULL,
        recorded_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (source, source_id)
      );
      CREATE INDEX ix_finance_entries_paid ON finance_entries (paid_at DESC);
      CREATE INDEX ix_finance_entries_admin ON finance_entries (admin_id, paid_at DESC);
      CREATE INDEX ix_finance_entries_payer ON finance_entries (payer_partner_id, paid_at DESC);
    `, { transaction }));
  },
  async down(q) { await q.sequelize.query("DROP TABLE IF EXISTS finance_entries;"); },
};
