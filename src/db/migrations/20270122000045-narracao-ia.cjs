"use strict";
/** Texto da narração escrito pela IA, um por título, valendo para toda a rede.
 *   situacao: pronto; sem_fonte (não há artigo na Wikipédia) ou ruim (a IA não entregou texto que sirva): os dois são tentados de novo depois.
 *   narration_ai_usage: pedidos por dia, no fuso em que o Google zera a cota gratuita (Los Angeles). */
module.exports = {
  async up(q) {
    await q.sequelize.query(`CREATE TABLE narration_texts (
      type varchar(5) NOT NULL, tmdb_id integer NOT NULL, situacao varchar(10) NOT NULL, versoes jsonb NOT NULL DEFAULT '[]',
      fonte_titulo varchar(300), fonte_url text, idioma varchar(5), modelo varchar(80), created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (type, tmdb_id))`);
    await q.sequelize.query(`CREATE TABLE narration_ai_usage (day date PRIMARY KEY, calls integer NOT NULL DEFAULT 0, errors integer NOT NULL DEFAULT 0)`);
  },
  async down(q) { await q.sequelize.query(`DROP TABLE IF EXISTS narration_texts`); await q.sequelize.query(`DROP TABLE IF EXISTS narration_ai_usage`); },
};
