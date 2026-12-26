"use strict";
/** Degraus do preço do crédito. Migração aditiva: sem nada preenchido, os preços continuam como estavam.
 *  panel_markup: lucro definido pela própria revenda; panel_can_price: liberação dela (NULL = regra da rede);
 *  panel_price_rule: regra de degraus da árvore de um Master do topo (NULL = regra da rede). */
module.exports = {
  async up(q) {
    await q.sequelize.query(`ALTER TABLE partners ADD COLUMN panel_markup jsonb, ADD COLUMN panel_can_price boolean, ADD COLUMN panel_price_rule jsonb;`);
  },
  async down(q) {
    await q.sequelize.query(`ALTER TABLE partners DROP COLUMN panel_markup, DROP COLUMN panel_can_price, DROP COLUMN panel_price_rule;`);
  },
};
