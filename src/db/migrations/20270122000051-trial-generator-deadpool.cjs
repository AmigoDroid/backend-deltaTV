'use strict';
/** Gerador de teste pelo painel Deadpool: aceita o tipo novo. */
const set = (q, types) => q.sequelize.transaction(async (transaction) => {
  await q.sequelize.query('ALTER TABLE trial_generators DROP CONSTRAINT IF EXISTS ck_trial_generators_panel', { transaction });
  await q.sequelize.query(`ALTER TABLE trial_generators ADD CONSTRAINT ck_trial_generators_panel CHECK (panel_type IN (${types.map((t) => `'${t}'`).join(',')}))`, { transaction });
});
module.exports = {
  up: (q) => set(q, ['xui', 'xtream', 'chatbot', 'custom', 'deadpool']),
  async down(q) {
    await q.sequelize.query("UPDATE trial_generators SET panel_type = 'custom', enabled = false WHERE panel_type = 'deadpool'");
    await set(q, ['xui', 'xtream', 'chatbot', 'custom']);
  },
};
