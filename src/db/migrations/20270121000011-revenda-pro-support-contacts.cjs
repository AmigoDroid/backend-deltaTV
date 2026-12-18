"use strict";
/** Contatos de suporte que cada revenda configura para a rede abaixo dela (WhatsApp e Telegram). Migração aditiva. */
module.exports = {
  async up(q) {
    await q.sequelize.query(`ALTER TABLE partners ADD COLUMN IF NOT EXISTS support_whatsapp varchar(40), ADD COLUMN IF NOT EXISTS support_telegram varchar(64);`);
  },
  async down(q) {
    await q.sequelize.query(`ALTER TABLE partners DROP COLUMN IF EXISTS support_whatsapp, DROP COLUMN IF EXISTS support_telegram;`);
  },
};
