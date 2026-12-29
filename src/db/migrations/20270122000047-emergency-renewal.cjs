'use strict';
/** Renovação emergencial: { from: revenda acima, name, reason }. Vazio nos pedidos comuns.
 * partners.renew_tries: { from, due, n } = tentativas de renovar com a revenda acima neste vencimento. */
module.exports = {
  async up(q) {
    await q.sequelize.query(`ALTER TABLE revenda_pro_orders ADD COLUMN IF NOT EXISTS emergency jsonb;
      ALTER TABLE pix_charges ADD COLUMN IF NOT EXISTS emergency jsonb;
      ALTER TABLE partners ADD COLUMN IF NOT EXISTS renew_tries jsonb;`);
  },
  async down(q) {
    await q.sequelize.query(`ALTER TABLE revenda_pro_orders DROP COLUMN IF EXISTS emergency;
      ALTER TABLE pix_charges DROP COLUMN IF EXISTS emergency;
      ALTER TABLE partners DROP COLUMN IF EXISTS renew_tries;`);
  },
};
