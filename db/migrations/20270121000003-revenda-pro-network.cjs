"use strict";
/**
 * Revenda Pro por rede: link de convite, forma de recebimento e pedidos de crédito de cada rede.
 * network_id = id do Admin dono da rede; o UUID zerado é a rede da própria DeltaTV. Migração aditiva.
 */
module.exports = {
  async up(q) {
    await q.sequelize.query(`
      CREATE TABLE revenda_pro_networks (
        network_id uuid PRIMARY KEY,
        invite_token varchar(64) UNIQUE,
        payment_method varchar(20) CHECK (payment_method IN ('platform','pix_key','mercadopago')),
        pix_key_type varchar(12),
        pix_key varchar(120),
        pix_name varchar(60),
        pix_city varchar(40),
        mp_token_enc text,
        contact varchar(200),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE revenda_pro_orders (
        id uuid PRIMARY KEY,
        network_id uuid NOT NULL,
        partner_id uuid NOT NULL REFERENCES partners(id),
        credits integer NOT NULL CHECK (credits > 0),
        amount_cents integer NOT NULL CHECK (amount_cents > 0),
        method varchar(20) NOT NULL CHECK (method IN ('pix_key','mercadopago')),
        status varchar(12) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','claimed','paid','rejected','cancelled','expired')),
        qr_code text,
        qr_base64 text,
        provider_ref varchar(40),
        mp_token_enc text,
        note varchar(300),
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz,
        checked_at timestamptz,
        paid_at timestamptz,
        decided_by uuid
      );
      CREATE INDEX idx_revenda_pro_orders_network ON revenda_pro_orders(network_id, status, created_at DESC);
      CREATE INDEX idx_revenda_pro_orders_partner ON revenda_pro_orders(partner_id, created_at DESC);
    `);
  },
  async down(q) {
    await q.sequelize.query(`DROP TABLE revenda_pro_orders; DROP TABLE revenda_pro_networks;`);
  },
};
