"use strict";
/** Painel Sigma residencial: liga/desliga o auto-renovar dos vencidos e o teto por sincronização. Migração aditiva: só duas colunas. */
module.exports = {
  async up(q) {
    await q.sequelize.query(`
      ALTER TABLE sigma_panels ADD COLUMN IF NOT EXISTS auto_renovar boolean NOT NULL DEFAULT false;
      ALTER TABLE sigma_panels ADD COLUMN IF NOT EXISTS cap integer NOT NULL DEFAULT 50;
    `);
  },
  async down(q) { await q.sequelize.query(`ALTER TABLE sigma_panels DROP COLUMN IF EXISTS auto_renovar; ALTER TABLE sigma_panels DROP COLUMN IF EXISTS cap;`); },
};
