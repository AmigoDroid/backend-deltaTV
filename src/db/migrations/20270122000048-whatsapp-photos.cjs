'use strict';
/** Link da foto de perfil do WhatsApp dos clientes (a imagem não é guardada). phone: só dígitos, celular do Brasil sem o nono dígito.
 * misses: respostas vazias (ou falhas) seguidas; next_check_at: quando tentar de novo se a consulta falhou; vazio = não consulta mais.
 * whatsapp_bots: consultas de foto feitas no dia (UTC), para o limite valer mesmo se o servidor reiniciar, e o último "Atualizar fotos". */
module.exports = {
  async up(q) {
    await q.sequelize.query(`CREATE TABLE IF NOT EXISTS whatsapp_photos (
      bot_id uuid NOT NULL REFERENCES whatsapp_bots(id) ON DELETE CASCADE,
      phone varchar(20) NOT NULL,
      jid varchar(80),
      url text,
      expires_at timestamptz,
      misses smallint NOT NULL DEFAULT 0,
      failed boolean NOT NULL DEFAULT false,
      checked_at timestamptz NOT NULL DEFAULT now(),
      next_check_at timestamptz,
      PRIMARY KEY (bot_id, phone));
      ALTER TABLE whatsapp_bots ADD COLUMN IF NOT EXISTS photos_day date;
      ALTER TABLE whatsapp_bots ADD COLUMN IF NOT EXISTS photos_used integer NOT NULL DEFAULT 0;
      ALTER TABLE whatsapp_bots ADD COLUMN IF NOT EXISTS photos_refreshed_at timestamptz;`);
  },
  async down(q) { await q.sequelize.query(`DROP TABLE IF EXISTS whatsapp_photos;
    ALTER TABLE whatsapp_bots DROP COLUMN IF EXISTS photos_day, DROP COLUMN IF EXISTS photos_used, DROP COLUMN IF EXISTS photos_refreshed_at;`); },
};
