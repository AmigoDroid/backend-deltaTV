#!/usr/bin/env node
/**
 * Exame do banco de verdade: só lê, não muda nada (a conexão fica em modo somente leitura).
 * Uso: node scripts/db-check.mjs
 * Não mostra nome, telefone, MAC, código, senha nem token: só contagens e tamanhos.
 * db-check.schema.json é a foto das tabelas depois da migration 49; ao criar outra migration, ela aparece como "a mais" até a foto ser refeita.
 */
import fs from "node:fs";
import { QueryTypes } from "sequelize";
import { sequelize } from "../src/db/sequelize.js";
import { HISTORY_RULES } from "../src/jobs/history-cleanup.js";

const here = new URL(".", import.meta.url);
const expected = JSON.parse(fs.readFileSync(new URL("db-check.schema.json", here), "utf8"));
const files = fs.readdirSync(new URL("../src/db/migrations", here)).filter((f) => f.endsWith(".cjs"));
let tx; let bad = 0;
const q = async (sql) => {
  await sequelize.query("SAVEPOINT s", { transaction: tx });
  try { return await sequelize.query(sql, { type: QueryTypes.SELECT, transaction: tx }); }
  catch (e) { await sequelize.query("ROLLBACK TO SAVEPOINT s", { transaction: tx }); return { error: e.message.slice(0, 160) }; }
};
const title = (t) => console.log(`\n== ${t}`);
const list = (rows, line) => (rows.error ? console.log(`   não deu para conferir: ${rows.error}`) : rows.length ? rows.forEach((r) => console.log(`   ${line(r)}`)) : console.log("   nada"));
/** Uma contagem que deveria ser zero. */
const zero = async (label, sql) => { const r = await q(`SELECT count(*)::int AS n FROM (${sql}) x`); if (r.error) return console.log(`   [?]     ${label}: ${r.error}`); if (r[0].n) bad += 1; return console.log(`   ${r[0].n ? "[VER]  " : "[ok]   "} ${label}: ${r[0].n}`); };
/** Órfãos: aponta para algo que não existe mais. */
const orphan = (table, col, target) => zero(`${table}.${col} aponta para ${target} que não existe`, `SELECT 1 FROM ${table} t WHERE t.${col} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${target} x WHERE x.id::text = t.${col}::text)`);

try {
  tx = await sequelize.transaction();
  await sequelize.query("SET TRANSACTION READ ONLY", { transaction: tx });
  await sequelize.query("SET LOCAL statement_timeout = '60s'", { transaction: tx });

  title("1. Migrations");
  const done = await q(`SELECT name FROM "SequelizeMeta"`);
  if (done.error) console.log(`   ${done.error}`); else {
    const names = new Set(done.map((r) => r.name)); const missing = files.filter((f) => !names.has(f)); const extra = [...names].filter((n) => !files.includes(n));
    console.log(`   aplicadas ${names.size} de ${files.length}`); if (missing.length || extra.length) bad += 1;
    missing.forEach((m) => console.log(`   [VER]   falta aplicar: ${m}`)); extra.forEach((m) => console.log(`   [VER]   aplicada, mas sem arquivo: ${m}`));
  }

  title("2. Tabelas e colunas diferentes do projeto");
  const cols = await q(`SELECT table_name t, column_name c FROM information_schema.columns JOIN information_schema.tables USING (table_schema, table_name) WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'SequelizeMeta'`);
  if (!cols.error) {
    const real = {}; for (const { t, c } of cols) (real[t] ??= new Set()).add(c);
    const diff = [...Object.keys(expected).filter((t) => !real[t]).map((t) => `falta a tabela ${t}`), ...Object.keys(real).filter((t) => !expected[t]).map((t) => `tabela a mais: ${t}`),
      ...Object.entries(expected).flatMap(([t, cs]) => (real[t] ? [...cs.filter((c) => !real[t].has(c)).map((c) => `falta a coluna ${t}.${c}`), ...[...real[t]].filter((c) => !cs.includes(c)).map((c) => `coluna a mais: ${t}.${c}`)] : []))];
    if (diff.length) bad += 1; diff.forEach((d) => console.log(`   [VER]   ${d}`)); if (!diff.length) console.log("   [ok]    igual ao projeto");
  }
  await zero("índices quebrados", "SELECT 1 FROM pg_index WHERE NOT indisvalid");

  title("3. Tamanho");
  list(await q("SELECT pg_size_pretty(pg_database_size(current_database())) AS s"), (r) => `banco inteiro: ${r.s}`);
  list(await q(`SELECT relname t, pg_size_pretty(pg_total_relation_size(relid)) s, n_live_tup::bigint n, n_dead_tup::bigint d FROM pg_stat_user_tables WHERE schemaname = 'public' ORDER BY pg_total_relation_size(relid) DESC LIMIT 15`), (r) => `${r.t}: ${r.s}, ~${r.n} linhas${Number(r.d) > 10000 ? `, ${r.d} mortas` : ""}`);

  title("4. Tabelas vazias");
  const empty = [];
  for (const t of Object.keys(expected)) { const r = await q(`SELECT EXISTS (SELECT 1 FROM "${t}") AS has`); if (!r.error && !r[0].has) empty.push(t); }
  console.log(`   ${empty.length}: ${empty.join(", ") || "nenhuma"}`);

  title("5. Histórico");
  for (const [t, c] of [["audit_logs", "created_at"], ["login_history", "created_at"], ["auth_sessions", "created_at"], ["device_sessions", "created_at"], ["device_scoped_sessions", "created_at"], ["email_deliveries", "created_at"], ["notification_campaigns", "created_at"], ["panel_alerts", "created_at"], ["trial_generations", "created_at"]])
    list(await q(`SELECT count(*)::int n, count(*) FILTER (WHERE ${c} < now() - interval '90 days')::int old FROM ${t}`), (r) => `${t}: ${r.n} linhas, ${r.old} com mais de 90 dias`);

  for (const r of HISTORY_RULES) list(await q(`SELECT count(*)::int n FROM ${r.table} t WHERE ${r.where}`), (x) => `a limpeza diária vai apagar: ${r.name}: ${x.n}`);

  title("6. Leitura pesada (tabela grande lida inteira muitas vezes)");
  list(await q(`SELECT relname t, seq_scan::bigint n, (seq_tup_read / GREATEST(seq_scan, 1))::bigint avg FROM pg_stat_user_tables WHERE schemaname = 'public' AND n_live_tup > 2000 AND seq_scan > 100 ORDER BY seq_tup_read DESC LIMIT 8`), (r) => `${r.t}: ${r.n} vezes, ~${r.avg} linhas cada`);

  title("7. Dados estranhos (confira o que não for 0)");
  await zero("código ativo sem DNS", `SELECT 1 FROM partner_codes WHERE deleted_at IS NULL AND status = 'active' AND provider_id IS NULL AND NOT EXISTS (SELECT 1 FROM code_server_pools p WHERE p.code_id = partner_codes.id)`);
  await zero("código ativo com DNS apagado", `SELECT 1 FROM partner_codes c JOIN partner_providers p ON p.id = c.provider_id WHERE c.deleted_at IS NULL AND c.status = 'active' AND p.deleted_at IS NOT NULL`);
  await zero("DNS com mais de um código ativo", `SELECT 1 FROM partner_codes WHERE deleted_at IS NULL AND status = 'active' AND provider_id IS NOT NULL GROUP BY provider_id HAVING count(*) > 1`);
  await zero("TV ativa em DNS apagado", `SELECT 1 FROM activations a JOIN partner_providers p ON p.id = a.provider_id WHERE a.status = 'active' AND p.deleted_at IS NOT NULL`);
  await zero("TV ligada a DNS de outra conta", `SELECT 1 FROM activations a JOIN partner_providers p ON p.id = a.provider_id WHERE a.status <> 'revoked' AND a.partner_id IS NOT NULL AND p.partner_id <> a.partner_id`);
  await zero("TV ligada a código de outra conta", `SELECT 1 FROM activations a JOIN partner_codes c ON c.id = a.partner_code_id WHERE a.status <> 'revoked' AND a.partner_id IS NOT NULL AND c.partner_id <> a.partner_id`);
  await zero("TV ativa com código apagado", `SELECT 1 FROM activations a JOIN partner_codes c ON c.id = a.partner_code_id WHERE a.status = 'active' AND c.deleted_at IS NOT NULL`);
  await zero("mesma TV cadastrada como cliente em mais de uma conta", `SELECT 1 FROM reseller_clients GROUP BY mac HAVING count(DISTINCT partner_id) > 1`);
  await zero("ficha de cliente ligada a aparelho de outro MAC", `SELECT 1 FROM reseller_clients c JOIN devices d ON d.id = c.device_id WHERE d.mac IS NOT NULL AND d.mac <> c.mac`);
  await zero("ficha de cliente sem nenhuma TV ativa na conta", `SELECT 1 FROM reseller_clients c WHERE NOT EXISTS (SELECT 1 FROM activations a WHERE a.partner_id = c.partner_id AND a.mac = c.mac AND a.status <> 'revoked')`);
  await zero("grupo de cliente que não existe mais", `SELECT 1 FROM reseller_clients c WHERE group_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM reseller_clients m WHERE m.id = c.group_id AND m.partner_id = c.partner_id)`);
  await zero("conta apagada com revenda ativa embaixo", `SELECT 1 FROM partners c JOIN partners p ON p.id = c.parent_partner_id WHERE p.status = 'deleted' AND c.status = 'active'`);
  await zero("telefone de cliente em formato inválido", `SELECT 1 FROM reseller_clients WHERE phone IS NOT NULL AND length(regexp_replace(phone, '\\D', '', 'g')) NOT BETWEEN 10 AND 15`);

  title("8. Dinheiro e créditos (o certo é 0)");
  await zero("saldo de créditos diferente do extrato", `SELECT 1 FROM credit_wallets w LEFT JOIN (SELECT partner_id, sum(delta) s FROM credit_ledger GROUP BY 1) l USING (partner_id) WHERE w.balance <> COALESCE(l.s, 0)`);
  await zero("estoque de licenças diferente do extrato", `SELECT 1 FROM license_stock w LEFT JOIN (SELECT partner_id, months, sum(delta) s FROM license_stock_ledger GROUP BY 1, 2) l USING (partner_id, months) WHERE w.quantity <> COALESCE(l.s, 0)`);
  await zero("mesmo pagamento usado em dois pedidos do Revenda Pro", `SELECT 1 FROM revenda_pro_orders WHERE provider_ref IS NOT NULL AND status = 'paid' GROUP BY method, provider_ref HAVING count(*) > 1`);
  await zero("mesmo pagamento usado em duas renovações do WhatsApp", `SELECT 1 FROM whatsapp_renewals WHERE paid_at IS NOT NULL AND COALESCE(mp_payment_id, ip_transaction_nsu) IS NOT NULL GROUP BY provider, COALESCE(mp_payment_id, ip_transaction_nsu) HAVING count(*) > 1`);
  await zero("Pix pago e não entregue há mais de 1 hora", `SELECT 1 FROM pix_charges WHERE status = 'paid' AND fulfilled_at IS NULL AND paid_at < now() - interval '1 hour'`);
  await zero("chaves antigas do Mercado Pago guardadas em tabela sem uso", `SELECT 1 FROM reseller_master_pix_accounts`);

  title("9. Ligações quebradas (colunas que o banco não protege; o certo é 0)");
  for (const [t, c, x] of [["auth_sessions", "portal_partner_id", "partners"], ["code_failovers", "current_provider_id", "partner_providers"], ["device_provider_routes", "provider_id", "partner_providers"], ["device_trials", "license_id", "licenses"], ["pix_charges", "panel_id", "iptv_panels"], ["revenda_pro_orders", "panel_id", "iptv_panels"], ["trial_generations", "provider_id", "partner_providers"], ["tv_message_campaigns", "partner_id", "partners"], ["whatsapp_renewals", "activation_id", "activations"]]) await orphan(t, c, x);

  console.log(`\nFim. ${bad ? `${bad} ponto(s) marcados com [VER].` : "Nada marcado."} Nada foi alterado.`);
} catch (e) { console.error("Não consegui terminar:", e.message); process.exitCode = 1; } finally { await tx?.rollback().catch(() => {}); await sequelize.close(); }
