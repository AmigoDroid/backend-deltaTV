"use strict";
/*
 * Escudo de segurança: bloqueio automático de IPs que atacam a API (e o desbloqueio pelo Superadmin).
 *  - security_blocks: cada bloqueio (automático ou manual). Ativo enquanto unblocked_at IS NULL e expires_at > now().
 *  - security_allowlist: IPs/faixas que NUNCA são bloqueados (escritório, VPS de monitoramento...).
 *  - security_settings: liga/desliga o bloqueio automático (o painel mostra e altera).
 */
const UP = `
CREATE TABLE security_blocks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ip varchar(64) NOT NULL,
  reason varchar(32) NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  source varchar(16) NOT NULL DEFAULT 'auto',
  hits integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  unblocked_at timestamptz,
  unblocked_by uuid,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_security_blocks_source CHECK (source IN ('auto','manual'))
);
CREATE INDEX ix_security_blocks_active ON security_blocks (expires_at) WHERE unblocked_at IS NULL;
CREATE INDEX ix_security_blocks_ip ON security_blocks (ip, created_at DESC);

CREATE TABLE security_allowlist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cidr varchar(64) NOT NULL,
  note varchar(160),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ux_security_allowlist_cidr ON security_allowlist (cidr);

CREATE TABLE security_settings (
  key varchar(40) PRIMARY KEY,
  value jsonb NOT NULL,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO security_settings (key, value) VALUES ('auto_block', 'true'::jsonb);
`;
const DOWN = `DROP TABLE IF EXISTS security_settings; DROP TABLE IF EXISTS security_allowlist; DROP TABLE IF EXISTS security_blocks;`;
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction((transaction) => queryInterface.sequelize.query(UP, { transaction }));
  },
  async down(queryInterface) {
    await queryInterface.sequelize.transaction((transaction) => queryInterface.sequelize.query(DOWN, { transaction }));
  },
};
