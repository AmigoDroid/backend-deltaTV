"use strict";
// App white-label ↔ código do parceiro (pool de DNS) + rota atual de cada instalação white-label.
// - white_label_apps.partner_code_id: vínculo INTERNO definido pelo parceiro dono do app (o cliente nunca digita código).
//   NULL = comportamento antigo (lista white_label_app_servers). ON DELETE SET NULL: apagar o código não derruba o app.
// - Trigger garante no banco que o código pertence ao MESMO parceiro do app (a validação do serviço é a primeira barreira).
// - white_label_provider_routes: só a escolha ATUAL de DNS por instalação (uma linha). Não guarda URL, usuário ou senha.
//   Tabela própria: device_provider_routes referencia activations(id) e não serve para ativações white-label.
module.exports = {
  async up(q, S) {
    await q.sequelize.transaction(async (transaction) => {
      const sql = (text) => q.sequelize.query(text, { transaction });
      await q.addColumn("white_label_apps", "partner_code_id", {
        type: S.UUID, allowNull: true, references: { model: "partner_codes", key: "id" }, onDelete: "SET NULL",
      }, { transaction });
      await q.addIndex("white_label_apps", ["partner_code_id"], { name: "ix_white_label_apps_partner_code", transaction });
      await sql(`CREATE OR REPLACE FUNCTION wl_app_code_same_partner() RETURNS trigger AS $$
        BEGIN
          IF NEW.partner_code_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM partner_codes c WHERE c.id = NEW.partner_code_id AND c.partner_id = NEW.partner_id) THEN
            RAISE EXCEPTION 'WL_CODE_PARTNER_MISMATCH' USING ERRCODE = '23514';
          END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql`);
      await sql(`CREATE TRIGGER trg_wl_app_code_same_partner BEFORE INSERT OR UPDATE OF partner_code_id, partner_id
        ON white_label_apps FOR EACH ROW EXECUTE FUNCTION wl_app_code_same_partner()`);
      await sql(`CREATE TABLE white_label_provider_routes (
        wl_activation_id UUID PRIMARY KEY REFERENCES white_label_app_activations(id) ON DELETE CASCADE,
        provider_id UUID NOT NULL REFERENCES partner_providers(id) ON DELETE CASCADE,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      await sql("CREATE INDEX ix_wl_provider_routes_provider ON white_label_provider_routes(provider_id)");
    });
  },
  async down(q) {
    await q.sequelize.transaction(async (transaction) => {
      const sql = (text) => q.sequelize.query(text, { transaction });
      await sql("DROP TABLE IF EXISTS white_label_provider_routes");
      await sql("DROP TRIGGER IF EXISTS trg_wl_app_code_same_partner ON white_label_apps");
      await sql("DROP FUNCTION IF EXISTS wl_app_code_same_partner()");
      await q.removeIndex("white_label_apps", "ix_white_label_apps_partner_code", { transaction });
      await q.removeColumn("white_label_apps", "partner_code_id", { transaction });
    });
  },
};
