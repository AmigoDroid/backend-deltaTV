'use strict';
/** InfinitePay: transaction_nsu + slug do aviso não cabiam em 40 caracteres. Só aumenta o tamanho da coluna. */
module.exports = {
  async up(q) { await q.sequelize.query(`ALTER TABLE revenda_pro_orders ALTER COLUMN provider_ref TYPE varchar(330)`); },
  async down(q) { await q.sequelize.query(`ALTER TABLE revenda_pro_orders ALTER COLUMN provider_ref TYPE varchar(40) USING left(provider_ref, 40)`); },
};
