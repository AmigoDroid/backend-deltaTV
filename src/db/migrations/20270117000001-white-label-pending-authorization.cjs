"use strict";
// Apps white-label que se anunciam sozinhos: nascem "pending" (sem parceiro) e o superadmin autoriza.
// - partner_id passa a aceitar NULL (app ainda sem dono);
// - status ganha 'pending' e 'rejected';
// - plan_override: o superadmin pode liberar o app mesmo que o plano do parceiro não inclua apps;
// - billing_exempt: app liberado sem mensalidade (não exige paid_through);
// - registro do primeiro/último contato do app (plataforma, IP) para o superadmin decidir.
// Apps JÁ existentes recebem plan_override=true (grandfathering): nenhum app em produção deixa de funcionar por causa da nova regra.
module.exports = {
  async up(q, S) {
    await q.sequelize.transaction(async (transaction) => {
      const sql = (text) => q.sequelize.query(text, { transaction });
      await sql("ALTER TABLE white_label_apps ALTER COLUMN partner_id DROP NOT NULL");
      await sql("ALTER TABLE white_label_apps DROP CONSTRAINT IF EXISTS ck_white_label_app_status");
      await sql("ALTER TABLE white_label_apps ADD CONSTRAINT ck_white_label_app_status CHECK (status IN ('pending','rejected','draft','active','suspended','archived'))");
      // Um app pendente ainda não tem plano: o par (unlimited, NULL) é o marcador neutro aceito pelo CHECK existente.
      await q.addColumn("white_label_apps", "plan_override", { type: S.BOOLEAN, allowNull: false, defaultValue: false }, { transaction });
      await q.addColumn("white_label_apps", "billing_exempt", { type: S.BOOLEAN, allowNull: false, defaultValue: false }, { transaction });
      await q.addColumn("white_label_apps", "platform", { type: S.STRING(32) }, { transaction });
      await q.addColumn("white_label_apps", "first_seen_ip", { type: S.STRING(64) }, { transaction });
      await q.addColumn("white_label_apps", "first_seen_at", { type: S.DATE }, { transaction });
      await q.addColumn("white_label_apps", "last_seen_at", { type: S.DATE }, { transaction });
      await q.addColumn("white_label_apps", "authorized_at", { type: S.DATE }, { transaction });
      await q.addColumn("white_label_apps", "authorized_by", { type: S.UUID, references: { model: "admin_users", key: "id" }, onDelete: "SET NULL" }, { transaction });
      await sql("UPDATE white_label_apps SET plan_override = TRUE WHERE status <> 'archived'");
      await sql("ALTER TABLE white_label_apps ADD CONSTRAINT ck_white_label_pending_no_partner CHECK (status NOT IN ('draft','active','suspended') OR partner_id IS NOT NULL)");
      await q.addIndex("white_label_apps", ["status", "first_seen_at"], { name: "ix_white_label_apps_status_seen", transaction });
    });
  },
  async down(q) {
    await q.sequelize.transaction(async (transaction) => {
      const sql = (text) => q.sequelize.query(text, { transaction });
      await q.removeIndex("white_label_apps", "ix_white_label_apps_status_seen", { transaction });
      await sql("DELETE FROM white_label_apps WHERE partner_id IS NULL");
      await sql("UPDATE white_label_apps SET status = 'archived' WHERE status IN ('pending','rejected')");
      await sql("ALTER TABLE white_label_apps DROP CONSTRAINT IF EXISTS ck_white_label_pending_no_partner");
      for (const column of ["authorized_by", "authorized_at", "last_seen_at", "first_seen_at", "first_seen_ip", "platform", "billing_exempt", "plan_override"])
        await q.removeColumn("white_label_apps", column, { transaction });
      await sql("ALTER TABLE white_label_apps DROP CONSTRAINT IF EXISTS ck_white_label_app_status");
      await sql("ALTER TABLE white_label_apps ADD CONSTRAINT ck_white_label_app_status CHECK (status IN ('draft','active','suspended','archived'))");
      await sql("ALTER TABLE white_label_apps ALTER COLUMN partner_id SET NOT NULL");
    });
  },
};
