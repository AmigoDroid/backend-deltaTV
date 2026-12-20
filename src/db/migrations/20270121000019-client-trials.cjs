"use strict";
/* Clientes em teste grátis (Revenda Pro): etiqueta "Teste", hora em que acaba, quando virou cliente e o aviso de fim já enviado. */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`
      ALTER TABLE reseller_clients
        ADD COLUMN IF NOT EXISTS is_trial boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS trial_ends_at timestamptz,
        ADD COLUMN IF NOT EXISTS trial_converted_at timestamptz,
        ADD COLUMN IF NOT EXISTS trial_notified_at timestamptz;
      CREATE INDEX IF NOT EXISTS ix_reseller_clients_trial ON reseller_clients (partner_id, trial_ends_at) WHERE is_trial;
      CREATE INDEX IF NOT EXISTS ix_reseller_clients_converted ON reseller_clients (partner_id, trial_converted_at) WHERE trial_converted_at IS NOT NULL;`);
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query(`
      DROP INDEX IF EXISTS ix_reseller_clients_trial; DROP INDEX IF EXISTS ix_reseller_clients_converted;
      ALTER TABLE reseller_clients DROP COLUMN IF EXISTS is_trial, DROP COLUMN IF EXISTS trial_ends_at,
        DROP COLUMN IF EXISTS trial_converted_at, DROP COLUMN IF EXISTS trial_notified_at;`);
  },
};
