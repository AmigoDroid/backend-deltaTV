#!/usr/bin/env node
/**
 * Exame do banco de verdade: só lê, não muda nada (a conexão fica em modo somente leitura).
 * Uso: node scripts/db-check.mjs            só contagens e tamanhos (não mostra nome, telefone, MAC, código, senha nem token)
 *      node scripts/db-check.mjs --detalhes  mostra também quais são os itens da parte 7 (nome da conta, cliente, MAC e código): não publique
 * db-check.schema.json é a foto das tabelas depois da migration 50; ao criar outra migration, ela aparece como "a mais" até a foto ser refeita.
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

  if (process.argv.includes("--detalhes")) {
    console.log("\n   Detalhes (tem dados de clientes: não publique)");
    const show = async (label, sql, line) => { console.log(`   - ${label}:`); list(await q(sql), (r) => `  ${line(r)}`); };
    await show("código ativo sem DNS", `SELECT p.name AS conta, c.code FROM partner_codes c JOIN partners p ON p.id = c.partner_id WHERE c.deleted_at IS NULL AND c.status = 'active' AND c.provider_id IS NULL AND NOT EXISTS (SELECT 1 FROM code_server_pools s WHERE s.code_id = c.id) LIMIT 30`, (r) => `${r.conta}: código ${r.code}`);
    await show("DNS com mais de um código ativo", `SELECT p.name AS conta, v.name AS dns, string_agg(c.code || ' (criado em ' || to_char(c.created_at, 'DD/MM/YYYY') || COALESCE(' por ' || (SELECT u.name FROM admin_users u WHERE u.id::text = c.created_by::text), ' pelo sistema') || ', ' || (SELECT count(*) FROM activations a WHERE a.partner_code_id = c.id AND a.status <> 'revoked') || ' TVs)', ', ' ORDER BY c.created_at) AS codigos FROM partner_codes c JOIN partners p ON p.id = c.partner_id JOIN partner_providers v ON v.id = c.provider_id
      WHERE c.deleted_at IS NULL AND c.status = 'active' GROUP BY p.name, v.id, v.name HAVING count(*) > 1 LIMIT 30`, (r) => `${r.conta}, ${r.dns}: ${r.codigos}`);
    await show("TV ativa com código apagado", `SELECT p.name AS conta, a.mac, c.code, to_char(c.deleted_at, 'DD/MM/YYYY') AS dia, v.name AS dns, (SELECT string_agg(n.code, ', ') FROM partner_codes n WHERE n.partner_id = a.partner_id AND n.provider_id = a.provider_id AND n.deleted_at IS NULL AND n.status = 'active') AS novo
      FROM activations a JOIN partner_codes c ON c.id = a.partner_code_id LEFT JOIN partners p ON p.id = a.partner_id LEFT JOIN partner_providers v ON v.id = a.provider_id WHERE a.status = 'active' AND c.deleted_at IS NOT NULL LIMIT 30`, (r) => `${r.conta}, TV ${r.mac}, DNS ${r.dns || "nenhum"}: código ${r.code} apagado em ${r.dia}. Código em uso neste DNS: ${r.novo || "nenhum"}`);
    await show("mesma TV em mais de uma conta", `SELECT c.mac, string_agg(p.name || ' (' || c.name || ')', ' e ' ORDER BY c.created_at) AS contas FROM reseller_clients c JOIN partners p ON p.id = c.partner_id GROUP BY c.mac HAVING count(DISTINCT c.partner_id) > 1 LIMIT 30`, (r) => `TV ${r.mac}: ${r.contas}`);
    await show("ficha de cliente sem TV ativa na conta", `SELECT p.name AS conta, c.name AS cliente, c.mac FROM reseller_clients c JOIN partners p ON p.id = c.partner_id WHERE NOT EXISTS (SELECT 1 FROM activations a WHERE a.partner_id = c.partner_id AND a.mac = c.mac AND a.status <> 'revoked') LIMIT 30`, (r) => `${r.conta}: ${r.cliente}, TV ${r.mac}`);
    await show("DNS que mais mudaram de estado nos últimos 7 dias", `SELECT p.name AS conta, v.name AS dns, count(*)::int AS n, count(*) FILTER (WHERE e.state = 'down')::int AS quedas, count(*) FILTER (WHERE e.state = 'slow')::int AS lento FROM provider_health_events e JOIN partner_providers v ON v.id = e.provider_id JOIN partners p ON p.id = v.partner_id
      WHERE e.occurred_at > now() - interval '7 days' GROUP BY p.name, v.id, v.name ORDER BY 3 DESC LIMIT 8`, (r) => `${r.conta}, ${r.dns}: ${r.n} mudanças, ${r.quedas} quedas, ${r.lento} vezes lento`);
    // Quedas de 7 dias, uma vez por endereço (várias contas podem usar o mesmo DNS). "Juntas": pelo menos 3 outros endereços caíram nos mesmos 30 s.
    const FALLS = `WITH one AS (SELECT DISTINCT ON (lower(rtrim(base_url, '/'))) id, lower(rtrim(base_url, '/')) AS url, name FROM partner_providers WHERE deleted_at IS NULL AND status = 'active' ORDER BY 2, created_at),
      ev AS (SELECT o.url, o.name, e.state, e.note, e.occurred_at AS at, lag(e.state) OVER w AS before, min(CASE WHEN e.state NOT IN ('down', 'suspect') THEN e.occurred_at END) OVER (PARTITION BY e.provider_id ORDER BY e.occurred_at DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS back
        FROM provider_health_events e JOIN one o ON o.id = e.provider_id WHERE e.occurred_at > now() - interval '7 days' WINDOW w AS (PARTITION BY e.provider_id ORDER BY e.occurred_at)),
      falls AS (SELECT url, name, at, note, floor(extract(epoch FROM at) / 30) AS slot, extract(epoch FROM back - at) AS secs FROM ev WHERE state = 'down' AND before IS DISTINCT FROM 'down'),
      slots AS (SELECT slot, count(DISTINCT url) - 1 AS others FROM falls GROUP BY slot),
      f AS (SELECT falls.*, slots.others FROM falls JOIN slots USING (slot))`;
    const PCT = (cond) => `round(100.0 * count(*) FILTER (WHERE ${cond}) / count(*))::int`;
    const COLS = `count(*)::int AS n, round((percentile_cont(0.5) WITHIN GROUP (ORDER BY secs))::numeric)::int AS meio, ${PCT("secs < 30")} AS curtas, ${PCT("secs >= 300")} AS longas, ${PCT("others >= 3")} AS juntas`;
    const text = (r) => `${r.n} quedas, duração típica ${r.meio ?? "?"} s, ${r.curtas}% com menos de 30 s, ${r.longas}% com 5 min ou mais, ${r.juntas}% juntas com outros DNS`;
    await show("quedas em 7 dias, todos os DNS", `${FALLS} SELECT (SELECT count(*) FROM one)::int AS urls, count(DISTINCT url)::int AS com, ${COLS} FROM f HAVING count(*) > 0`, (r) => `${r.com} de ${r.urls} endereços caíram: ${text(r)}`);
    await show("quedas por dia (compare antes e depois de uma correção)", `${FALLS} SELECT to_char(at AT TIME ZONE 'America/Sao_Paulo', 'DD/MM') AS dia, ${COLS} FROM f GROUP BY 1, date_trunc('day', at AT TIME ZONE 'America/Sao_Paulo') ORDER BY date_trunc('day', at AT TIME ZONE 'America/Sao_Paulo')`, (r) => `${r.dia}: ${text(r)}`);
    await show("quedas por hora, últimas 12 horas", `${FALLS} SELECT to_char(h, 'DD/MM HH24"h"') AS hora, (SELECT count(*)::int FROM f WHERE date_trunc('hour', f.at AT TIME ZONE 'America/Sao_Paulo') = h) AS n
      FROM generate_series(date_trunc('hour', now() AT TIME ZONE 'America/Sao_Paulo') - interval '11 hours', date_trunc('hour', now() AT TIME ZONE 'America/Sao_Paulo'), interval '1 hour') h ORDER BY h`, (r) => `${r.hora}: ${r.n}`);
    await show("quedas em 7 dias, por DNS", `${FALLS} SELECT name, ${COLS} FROM f GROUP BY url, name ORDER BY 2 DESC LIMIT 12`, (r) => `${r.name}: ${text(r)}`);
    await show("motivo das quedas", `${FALLS} SELECT COALESCE(NULLIF(regexp_replace(note, '[0-9]{1,3}(\\.[0-9]{1,3}){3}(:[0-9]+)?', '[ip]', 'g'), ''), 'sem motivo') AS motivo, count(*)::int AS n FROM f GROUP BY 1 ORDER BY 2 DESC LIMIT 8`, (r) => `${r.motivo}: ${r.n}`);
  }

  title("8. Dinheiro e créditos (o certo é 0)");
  await zero("saldo de créditos diferente do extrato", `SELECT 1 FROM credit_wallets w LEFT JOIN (SELECT partner_id, sum(delta) s FROM credit_ledger GROUP BY 1) l USING (partner_id) WHERE w.balance <> COALESCE(l.s, 0)`);
  await zero("estoque de licenças diferente do extrato", `SELECT 1 FROM license_stock w LEFT JOIN (SELECT partner_id, months, sum(delta) s FROM license_stock_ledger GROUP BY 1, 2) l USING (partner_id, months) WHERE w.quantity <> COALESCE(l.s, 0)`);
  await zero("mesmo pagamento usado em dois pedidos do Revenda Pro", `SELECT 1 FROM revenda_pro_orders WHERE provider_ref IS NOT NULL AND status = 'paid' GROUP BY method, provider_ref HAVING count(*) > 1`);
  await zero("mesmo pagamento usado em duas renovações do WhatsApp", `SELECT 1 FROM whatsapp_renewals WHERE paid_at IS NOT NULL AND COALESCE(mp_payment_id, ip_transaction_nsu) IS NOT NULL GROUP BY provider, COALESCE(mp_payment_id, ip_transaction_nsu) HAVING count(*) > 1`);
  await zero("Pix pago e não entregue há mais de 1 hora", `SELECT 1 FROM pix_charges WHERE status = 'paid' AND fulfilled_at IS NULL AND paid_at < now() - interval '1 hour'`);

  title("9. Ligações quebradas (colunas que o banco não protege; o certo é 0)");
  for (const [t, c, x] of [["auth_sessions", "portal_partner_id", "partners"], ["code_failovers", "current_provider_id", "partner_providers"], ["device_provider_routes", "provider_id", "partner_providers"], ["device_trials", "license_id", "licenses"], ["pix_charges", "panel_id", "iptv_panels"], ["revenda_pro_orders", "panel_id", "iptv_panels"], ["trial_generations", "provider_id", "partner_providers"], ["tv_message_campaigns", "partner_id", "partners"], ["whatsapp_renewals", "activation_id", "activations"]]) await orphan(t, c, x);

  console.log(`\nFim. ${bad ? `${bad} ponto(s) marcados com [VER].` : "Nada marcado."} Nada foi alterado.`);
} catch (e) { console.error("Não consegui terminar:", e.message); process.exitCode = 1; } finally { await tx?.rollback().catch(() => {}); await sequelize.close(); }
