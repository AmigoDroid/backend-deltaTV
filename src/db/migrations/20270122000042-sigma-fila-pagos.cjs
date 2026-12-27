"use strict";
/** Sigma residencial: só renova quem pagou.
 *   partner_providers.sigma_panel_id: o DNS é deste painel Sigma (é assim que um pagamento acha o painel certo).
 *   sigma_renewals: a fila. Uma linha por pagamento confirmado e usuário IPTV; sem linha aqui, nada é renovado.
 *   whatsapp_renewals.line_rest: o que já aconteceu nas outras linhas do mesmo pagamento, enquanto o Sigma não responde. */
module.exports = {
  async up(q) {
    await q.sequelize.transaction((transaction) => q.sequelize.query(`
      ALTER TABLE partner_providers ADD COLUMN sigma_panel_id uuid REFERENCES sigma_panels(id) ON DELETE SET NULL;
      CREATE INDEX ix_partner_providers_sigma ON partner_providers (sigma_panel_id) WHERE sigma_panel_id IS NOT NULL;
      ALTER TABLE whatsapp_renewals ADD COLUMN line_rest jsonb;
      CREATE TABLE sigma_renewals (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
        panel_id uuid NOT NULL REFERENCES sigma_panels(id) ON DELETE CASCADE,
        renewal_id uuid NOT NULL REFERENCES whatsapp_renewals(id) ON DELETE CASCADE,
        username varchar(128) NOT NULL, months integer NOT NULL, paid_until date,
        status varchar(12) NOT NULL DEFAULT 'fila' CHECK (status IN ('fila','enviado','executando','renovado','conferir','falhou','cancelado')),
        attempts integer NOT NULL DEFAULT 0, retry boolean NOT NULL DEFAULT false, next_at timestamptz NOT NULL DEFAULT now(),
        task_id uuid REFERENCES sigma_tasks(id) ON DELETE SET NULL,
        reason varchar(400), panel_until timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (renewal_id, username)
      );
      CREATE INDEX ix_sigma_renewals_fila ON sigma_renewals (partner_id, next_at) WHERE status = 'fila';
      CREATE INDEX ix_sigma_renewals_partner ON sigma_renewals (partner_id, created_at DESC);
      CREATE INDEX ix_sigma_renewals_task ON sigma_renewals (task_id) WHERE task_id IS NOT NULL;
    `, { transaction }));
  },
  async down(q) {
    await q.sequelize.transaction((transaction) => q.sequelize.query(`DROP TABLE IF EXISTS sigma_renewals;
      ALTER TABLE whatsapp_renewals DROP COLUMN IF EXISTS line_rest;
      ALTER TABLE partner_providers DROP COLUMN IF EXISTS sigma_panel_id;`, { transaction }));
  },
};
