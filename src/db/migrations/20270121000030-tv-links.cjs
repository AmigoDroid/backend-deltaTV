"use strict";
/*
 * Link único que o bot manda ao cliente para ele mesmo pôr os canais na TV (lê o QR ou digita o MAC).
 * O acesso (usuário e senha da lista) fica cifrado aqui e nunca aparece no link nem na página. O código do link também fica cifrado
 * (para reenviar o mesmo link) e é achado pelo resumo (token_hash).
 */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`
      CREATE TABLE IF NOT EXISTS tv_links (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
        provider_id uuid NOT NULL REFERENCES partner_providers(id) ON DELETE CASCADE,
        phone varchar(40) NOT NULL,
        jid varchar(80),
        username varchar(128) NOT NULL,
        credentials_enc text NOT NULL,
        token_hash varchar(64) NOT NULL UNIQUE,
        token_enc text NOT NULL,
        trial_ends_at timestamptz,
        mac varchar(17),
        activations integer NOT NULL DEFAULT 0,
        used_at timestamptz,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS ix_tv_links_phone ON tv_links (partner_id, phone, created_at DESC);
    `);
  },
  async down(queryInterface) { await queryInterface.sequelize.query("DROP TABLE IF EXISTS tv_links;"); },
};
