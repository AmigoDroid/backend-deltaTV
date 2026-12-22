"use strict";
/*
 * Cliente com vários aparelhos. Cada aparelho continua sendo uma linha de reseller_clients (por MAC), então todo código que
 * acha o cliente pelo MAC (chatbot, renovação no app, aviso de vencimento) segue funcionando. Os aparelhos do mesmo cliente
 * têm o mesmo group_id, que é o id da linha principal.
 *
 * O gatilho mantém iguais em todos os aparelhos do grupo os dados do CLIENTE: nome, telefone, endereço, observações,
 * valor, vencimento e teste. Assim, qualquer caminho que renove ou edite um aparelho (Pix, app, chatbot, +1 mês)
 * vale para o cliente inteiro. Os dados do APARELHO (MAC, device_id) não são copiados.
 */
const SHARED = ["name", "phone", "address", "notes", "price_cents", "due_date", "is_trial", "trial_ends_at",
  "trial_converted_at", "trial_notified_at", "renew_reminded_for"];

module.exports = {
  async up(queryInterface) {
    const set = SHARED.map((c) => `${c} = NEW.${c}`).join(", ");
    const newRow = SHARED.map((c) => `NEW.${c}`).join(", ");
    const oldRow = SHARED.map((c) => `OLD.${c}`).join(", ");
    await queryInterface.sequelize.query(`
      ALTER TABLE reseller_clients ADD COLUMN IF NOT EXISTS group_id uuid;
      CREATE INDEX IF NOT EXISTS ix_reseller_clients_group ON reseller_clients (partner_id, group_id) WHERE group_id IS NOT NULL;

      CREATE OR REPLACE FUNCTION reseller_clients_group_sync() RETURNS trigger AS $$
      BEGIN
        -- só a alteração original se espalha (as cópias feitas aqui não disparam de novo)
        IF pg_trigger_depth() > 1 OR NEW.group_id IS NULL THEN RETURN NEW; END IF;
        IF TG_OP = 'UPDATE' AND ROW(${newRow}) IS NOT DISTINCT FROM ROW(${oldRow}) AND NEW.group_id IS NOT DISTINCT FROM OLD.group_id THEN RETURN NEW; END IF;
        UPDATE reseller_clients SET ${set}, updated_at = now()
         WHERE partner_id = NEW.partner_id AND group_id = NEW.group_id AND id <> NEW.id;
        RETURN NEW;
      END $$ LANGUAGE plpgsql;

      DROP TRIGGER IF EXISTS trg_reseller_clients_group_sync ON reseller_clients;
      CREATE TRIGGER trg_reseller_clients_group_sync AFTER UPDATE ON reseller_clients
        FOR EACH ROW EXECUTE FUNCTION reseller_clients_group_sync();
    `);
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query(`
      DROP TRIGGER IF EXISTS trg_reseller_clients_group_sync ON reseller_clients;
      DROP FUNCTION IF EXISTS reseller_clients_group_sync();
      DROP INDEX IF EXISTS ix_reseller_clients_group;
      ALTER TABLE reseller_clients DROP COLUMN IF EXISTS group_id;
    `);
  },
};
