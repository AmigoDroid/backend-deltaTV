'use strict';
/**
 * 1. Índice por data no histórico do DNS: a tela inicial do admin e a limpeza diária liam a tabela inteira.
 * 2. Trava: o mesmo pagamento não pode quitar dois pedidos do Revenda Pro nem duas renovações do WhatsApp.
 * 3. Remove reseller_master_pix_accounts (sem uso no código desde a migration 20261220), só se estiver vazia.
 * CONCURRENTLY: não trava o uso; por isso não abre transação. Se já houver pagamento repetido, avisa e segue sem aquela trava.
 */
const indexes = [
  ['idx_provider_health_events_recent', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_provider_health_events_recent ON provider_health_events (occurred_at DESC)'],
  ['ux_revenda_pro_orders_paid_ref', `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ux_revenda_pro_orders_paid_ref ON revenda_pro_orders (method, provider_ref)
    WHERE provider_ref IS NOT NULL AND status IN ('paid', 'waiting')`],
  ['ux_whatsapp_renewals_paid_mp', `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ux_whatsapp_renewals_paid_mp ON whatsapp_renewals (mp_payment_id)
    WHERE mp_payment_id IS NOT NULL AND paid_at IS NOT NULL`],
  ['ux_whatsapp_renewals_paid_ip', `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ux_whatsapp_renewals_paid_ip ON whatsapp_renewals (ip_transaction_nsu)
    WHERE ip_transaction_nsu IS NOT NULL AND paid_at IS NOT NULL`],
];

module.exports = {
  async up(q) {
    const run = (sql, replacements) => q.sequelize.query(sql, { replacements });
    const drop = (name) => run(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
    for (const [name, ddl] of indexes) {
      // Um índice inválido sobra se um CREATE INDEX CONCURRENTLY anterior foi interrompido.
      const [[old]] = await run(`SELECT i.indisvalid AS valid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_index i ON i.indexrelid = c.oid
        WHERE n.nspname = current_schema() AND c.relname = :name`, { name });
      if (old && !old.valid) await drop(name);
      try { await run(ddl); } catch (e) {
        if ((e.original?.code || e.parent?.code) !== '23505') throw e;
        await drop(name);
        console.warn(`ATENÇÃO: há pagamento repetido e a trava ${name} não foi criada. Rode node scripts/db-check.mjs e confira a parte 8.`);
      }
    }
    await run(`DO $$ BEGIN
      IF to_regclass('public.reseller_master_pix_accounts') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.reseller_master_pix_accounts) THEN DROP TABLE public.reseller_master_pix_accounts; END IF;
    END $$;`);
  },
  async down(q) {
    for (const [name] of [...indexes].reverse()) await q.sequelize.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
    await q.sequelize.query(`CREATE TABLE IF NOT EXISTS reseller_master_pix_accounts (
      partner_id uuid PRIMARY KEY REFERENCES partners(id) ON DELETE CASCADE, provider varchar(24) NOT NULL DEFAULT 'mercadopago', access_token_enc text NOT NULL,
      webhook_secret_enc text NOT NULL, merchant_id varchar(40) NOT NULL, active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`);
  },
};
