"use strict";
/** Integração Sigma residencial: worker num PC de casa executa o login; a VPS orquestra. Migração aditiva: só tabelas novas, nada do
 *  fluxo antigo é tocado.
 *   sigma_workers: o PC pareado (só o hash da chave dele). Senha do Sigma nunca entra aqui.
 *   sigma_panels: painéis Sigma cadastrados para esta integração, com URL/usuário/senha cifrados (como iptv_panels).
 *   sigma_tasks: cada tarefa pedida pela tela, o estado e quem pediu. O id vem da tela: o mesmo id é a mesma tarefa. */
module.exports = {
  async up(q) {
    await q.sequelize.transaction((transaction) => q.sequelize.query(`
      CREATE TABLE sigma_workers (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
        pair_hash char(64), pair_expires_at timestamptz, token_hash char(64),
        computer varchar(80),
        state varchar(20) NOT NULL DEFAULT 'parado', state_text varchar(400), last_seen_at timestamptz,
        created_by varchar(64), created_at timestamptz NOT NULL DEFAULT now(), paired_at timestamptz, revoked_at timestamptz
      );
      CREATE UNIQUE INDEX ux_sigma_workers_pair ON sigma_workers (pair_hash) WHERE pair_hash IS NOT NULL;
      CREATE UNIQUE INDEX ux_sigma_workers_token ON sigma_workers (token_hash) WHERE token_hash IS NOT NULL;
      CREATE INDEX ix_sigma_workers_partner ON sigma_workers (partner_id) WHERE revoked_at IS NULL;

      CREATE TABLE sigma_panels (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
        name varchar(80) NOT NULL, enc text NOT NULL, executor varchar(80),
        status varchar(12) NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo','inativo')),
        created_by varchar(64), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX ix_sigma_panels_partner ON sigma_panels (partner_id, created_at);

      CREATE TABLE sigma_tasks (
        id uuid PRIMARY KEY,
        partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
        worker_id uuid REFERENCES sigma_workers(id) ON DELETE SET NULL,
        panel_id uuid NOT NULL REFERENCES sigma_panels(id) ON DELETE CASCADE,
        kind varchar(30) NOT NULL,
        estado varchar(24) NOT NULL DEFAULT 'aguardando' CHECK (estado IN ('aguardando','em_execucao','autenticacao_concluida','falha_autenticacao','verificacao_humana','bloqueado','erro_comunicacao','concluido','cancelado')),
        report jsonb NOT NULL DEFAULT '{}', motivo varchar(400),
        actor_id varchar(64), actor_name varchar(160),
        created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, finished_at timestamptz
      );
      CREATE UNIQUE INDEX ux_sigma_tasks_ativa ON sigma_tasks (worker_id) WHERE estado IN ('aguardando','em_execucao');
      CREATE INDEX ix_sigma_tasks_partner ON sigma_tasks (partner_id, created_at DESC);
    `, { transaction }));
  },
  async down(q) { await q.sequelize.transaction((transaction) => q.sequelize.query(`DROP TABLE IF EXISTS sigma_tasks; DROP TABLE IF EXISTS sigma_panels; DROP TABLE IF EXISTS sigma_workers;`, { transaction })); },
};
