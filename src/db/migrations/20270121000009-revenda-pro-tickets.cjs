"use strict";
/**
 * Rede sem limite de níveis (toda conta do Revenda Pro pode criar a própria rede) e chamados de suporte.
 */
module.exports = {
  async up(q) {
    await q.sequelize.query(`UPDATE partners SET distribution_role='master' WHERE panel_plan IS NOT NULL;`);
    await q.sequelize.query(`CREATE TABLE revenda_pro_tickets (
      id uuid PRIMARY KEY,
      number serial NOT NULL,
      partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
      subject varchar(120) NOT NULL,
      description text NOT NULL,
      status varchar(16) NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved')),
      resolution text,
      resolved_by uuid,
      resolved_at timestamptz,
      chat_started_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );`);
    await q.sequelize.query(`CREATE INDEX revenda_pro_tickets_partner ON revenda_pro_tickets(partner_id, created_at DESC);`);
    await q.sequelize.query(`CREATE INDEX revenda_pro_tickets_status ON revenda_pro_tickets(status, created_at DESC);`);
  },
  async down(q) {
    await q.sequelize.query(`DROP TABLE revenda_pro_tickets;`);
  },
};
