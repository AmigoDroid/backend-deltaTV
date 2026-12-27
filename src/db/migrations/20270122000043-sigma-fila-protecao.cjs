"use strict";
/** Não renovar duas vezes quem a revenda já renovou direto no Sigma.
 *   base_until: vencimento do cliente no servidor IPTV na hora em que o pagamento caiu. Se avançou depois disso, alguém já renovou.
 *   force: a revenda conferiu e mandou renovar mesmo assim. */
module.exports = {
  async up(q) { await q.sequelize.query(`ALTER TABLE sigma_renewals ADD COLUMN base_until timestamptz, ADD COLUMN force boolean NOT NULL DEFAULT false`); },
  async down(q) { await q.sequelize.query(`ALTER TABLE sigma_renewals DROP COLUMN IF EXISTS base_until, DROP COLUMN IF EXISTS force`); },
};
