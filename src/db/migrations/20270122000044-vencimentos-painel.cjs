"use strict";
/** Última leitura do vencimento de cada cliente no painel IPTV, para comparar com a ficha do DeltaTV.
 *   client_id: ficha principal (cliente com várias TVs tem uma linha só). situacao: lido, sem_venc, recusada (o servidor não aceita o usuário) ou fora.
 *   datas: as datas quando as linhas do mesmo cliente vencem em dias diferentes. avisado: a diferença que já foi para o sino. */
module.exports = {
  async up(q) {
    await q.sequelize.query(`CREATE TABLE client_due_checks (
      client_id uuid PRIMARY KEY REFERENCES reseller_clients(id) ON DELETE CASCADE,
      partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
      situacao varchar(12) NOT NULL, panel_until date, datas text, username varchar(200),
      checked_at timestamptz NOT NULL DEFAULT now(), read_at timestamptz, avisado varchar(40), ignorado boolean NOT NULL DEFAULT false)`);
    await q.sequelize.query(`CREATE INDEX ix_client_due_checks_partner ON client_due_checks (partner_id, checked_at)`);
  },
  async down(q) { await q.sequelize.query(`DROP TABLE IF EXISTS client_due_checks`); },
};
