"use strict";
/** Sigma no navegador do administrador. Migração aditiva: só tabelas novas.
 *  sigma_browsers: o computador ligado à conta (só o hash da chave dele). Senha, cookie e token do Sigma nunca entram aqui.
 *  status "unsure": o pedido saiu para o Sigma e não deu para confirmar; a pessoa confere, nada é repetido sozinho.
 *  sigma_operations: cada pedido feito pela tela, quem pediu e como terminou. O id vem da tela: o mesmo pedido repetido é um só. */
module.exports = {
  async up(q) {
    await q.sequelize.transaction((transaction) => q.sequelize.query(`
      CREATE TABLE sigma_browsers (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
        pair_hash char(64), pair_expires_at timestamptz, token_hash char(64),
        origin varchar(300), computer varchar(80),
        state varchar(20) NOT NULL DEFAULT 'pairing', state_text varchar(400), last_seen_at timestamptz,
        created_by varchar(64), created_at timestamptz NOT NULL DEFAULT now(), paired_at timestamptz, revoked_at timestamptz
      );
      CREATE UNIQUE INDEX ux_sigma_browsers_pair ON sigma_browsers (pair_hash) WHERE pair_hash IS NOT NULL;
      CREATE UNIQUE INDEX ux_sigma_browsers_token ON sigma_browsers (token_hash) WHERE token_hash IS NOT NULL;
      CREATE INDEX ix_sigma_browsers_partner ON sigma_browsers (partner_id) WHERE revoked_at IS NULL;
      CREATE TABLE sigma_operations (
        id uuid PRIMARY KEY,
        partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
        browser_id uuid NOT NULL REFERENCES sigma_browsers(id) ON DELETE CASCADE,
        kind varchar(30) NOT NULL, target varchar(128), params jsonb NOT NULL DEFAULT '{}', status varchar(12) NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed','unsure')),
        reason varchar(400), summary jsonb NOT NULL DEFAULT '{}',
        actor_id varchar(64), actor_name varchar(160),
        created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, finished_at timestamptz
      );
      CREATE UNIQUE INDEX ux_sigma_operations_open ON sigma_operations (browser_id, kind) WHERE status IN ('queued','running');
      CREATE INDEX ix_sigma_operations_target ON sigma_operations (partner_id, kind, target, created_at DESC) WHERE target IS NOT NULL;
      CREATE INDEX ix_sigma_operations_partner ON sigma_operations (partner_id, created_at DESC);
    `, { transaction }));
  },
  async down(q) { await q.sequelize.transaction((transaction) => q.sequelize.query(`DROP TABLE IF EXISTS sigma_operations; DROP TABLE IF EXISTS sigma_browsers;`, { transaction })); },
};
