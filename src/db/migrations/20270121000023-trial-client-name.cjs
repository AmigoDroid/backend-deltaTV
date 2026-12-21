"use strict";
/* Testes gerados guardam também o nome do cliente (nome do WhatsApp ou o digitado na ativação), junto do telefone. */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`ALTER TABLE trial_generations ADD COLUMN IF NOT EXISTS client_name varchar(120);`);
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query(`ALTER TABLE trial_generations DROP COLUMN IF EXISTS client_name;`);
  },
};
