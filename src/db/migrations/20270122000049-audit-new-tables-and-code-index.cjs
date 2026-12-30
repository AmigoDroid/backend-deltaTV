'use strict';
/**
 * 1. Índice para contar as TVs de cada código (tela DNS e códigos). CONCURRENTLY: não trava o uso; por isso esta migration não abre transação.
 * 2. Auditoria por linha (deltatv_row_audit, ações do Superadmin) nas tabelas criadas depois de 19/12/2026, que ficaram de fora.
 * 3. A máscara da auditoria passa a cobrir também colunas cifradas (*_enc, enc), chave Pix, QR Code e hashes.
 * Nenhum dado é apagado. Tabela nova: chame attachRowAudit ou inclua em NO_ROW_AUDIT; tests/integration/db-structure.test.js cobra isso.
 */
const INDEX = 'ix_activations_partner_code';
/** Cópias, filas, caches e contadores: não são decisão de ninguém e encheriam o histórico. */
const NO_ROW_AUDIT = ['SequelizeMeta', 'audit_logs', 'app_theme_files', 'client_due_checks', 'device_provider_routes', 'finance_entries', 'msx_identities', 'narration_ai_usage',
  'narration_texts', 'partner_portal_usage_flushes', 'partner_portal_usage_hourly', 'service_package_inheritance_backup_20270115', 'sigma_browsers', 'sigma_operations', 'sigma_tasks',
  'sigma_workers', 'tv_links', 'whatsapp_chats', 'whatsapp_photos'];
const mask = (keys) => `CREATE OR REPLACE FUNCTION deltatv_mask_json(value jsonb, depth integer DEFAULT 0) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE output jsonb; BEGIN
 IF depth>8 THEN RETURN to_jsonb('[TRUNCATED]'::text); END IF;
 IF value IS NULL THEN RETURN NULL; END IF;
 CASE jsonb_typeof(value)
 WHEN 'object' THEN SELECT COALESCE(jsonb_object_agg(k,CASE WHEN k ~* '(${keys})' THEN to_jsonb('[REDACTED]'::text) ELSE deltatv_mask_json(v,depth+1) END),'{}'::jsonb) INTO output FROM jsonb_each(value) AS item(k,v);RETURN output;
 WHEN 'array' THEN SELECT COALESCE(jsonb_agg(deltatv_mask_json(v,depth+1)),'[]'::jsonb) INTO output FROM jsonb_array_elements(value) AS items(v);RETURN output;
 WHEN 'string' THEN IF length(value::text)>1600 THEN RETURN to_jsonb('[TRUNCATED]'::text); END IF;RETURN value;
 ELSE RETURN value; END CASE;
END $$;`;
const OLD_KEYS = 'pass(word)?|token|secret|credential|authorization|cookie|^code$|licensecode|partnercode|refresh|url';

module.exports = {
  NO_ROW_AUDIT,
  async up(q) {
    const run = (sql, replacements) => q.sequelize.query(sql, { replacements });
    // Um índice inválido sobra se um CREATE INDEX CONCURRENTLY anterior foi interrompido.
    const [[old]] = await run(`SELECT i.indisvalid AS valid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_index i ON i.indexrelid = c.oid
      WHERE n.nspname = current_schema() AND c.relname = :name`, { name: INDEX });
    if (old && !old.valid) await run(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
    await run(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX} ON activations (partner_code_id) WHERE partner_code_id IS NOT NULL`);

    await run(mask(`${OLD_KEYS}|_enc$|^enc$|_hash$|^pix_|^qr_|_pix_code$|_copy_paste$`));
    const [tables] = await run(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN (:skip)
      AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = format('public.%I', tablename)::regclass AND t.tgname = 'deltatv_row_audit') ORDER BY 1`, { skip: NO_ROW_AUDIT });
    // Um comando por tabela: cada uma fica travada só por um instante.
    for (const { name } of tables) await run(`CREATE TRIGGER deltatv_row_audit AFTER INSERT OR UPDATE OR DELETE ON public."${name}" FOR EACH ROW EXECUTE FUNCTION deltatv_row_audit()`);
  },
  // Só desfaz o índice: tirar a auditoria ou a máscara deixaria ações e segredos descobertos.
  async down(q) { await q.sequelize.query(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`); },
};
