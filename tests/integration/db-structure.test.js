// Estrutura do banco e limpeza do histórico: o que sai, o que fica, e nenhuma tabela nova sem decisão sobre auditoria.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
const db = await import("../../src/db/models/index.js"); const { sequelize } = db; const { cleanHistory } = await import("../../src/jobs/history-cleanup.js");
const { NO_ROW_AUDIT } = createRequire(import.meta.url)("../../src/db/migrations/20270122000049-audit-new-tables-and-code-index.cjs");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0];
after(() => sequelize.close());

test("toda tabela tem auditoria por linha ou está na lista das que não precisam", async () => {
  const rows = await sql(`SELECT tablename AS name, EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = format('public.%I', tablename)::regclass AND t.tgname = 'deltatv_row_audit') AS on FROM pg_tables WHERE schemaname = 'public'`);
  assert.deepEqual(rows.filter((r) => !r.on && !NO_ROW_AUDIT.includes(r.name)).map((r) => r.name), []);
  assert.deepEqual(rows.filter((r) => r.on && NO_ROW_AUDIT.includes(r.name)).map((r) => r.name), []);
});
test("a auditoria não guarda segredo, e só registra quando há quem fez", async () => {
  const p = (await db.Partner.create({ name: "Auditada", slug: `aud-${randomUUID().slice(0, 8)}`, kind: "reseller", startsAt: new Date(), endsAt: new Date(Date.now() + 9e8) })).id; const actor = randomUUID();
  const logs = () => sql(`SELECT action, metadata::text AS m FROM audit_logs WHERE entity_type = 'iptv_panels' AND actor_id = :actor ORDER BY id`, { actor });
  await sql(`INSERT INTO iptv_panels (partner_id, name, type, config_enc) VALUES (:p, 'Sem autor', 'x', 'SEGREDO-CIFRADO')`, { p }); assert.equal((await logs()).length, 0);
  await sequelize.transaction(async (transaction) => {
    await sequelize.query(`SELECT set_config('deltatv.audit_actor', :a, true)`, { replacements: { a: JSON.stringify({ id: actor, name: "Root" }) }, transaction });
    await sequelize.query(`UPDATE iptv_panels SET name = 'Novo nome', config_enc = 'OUTRO-CIFRADO' WHERE partner_id = :p`, { replacements: { p }, transaction });
  });
  const [l] = await logs(); assert.equal(l.action, "record.sql.update"); assert.match(l.m, /Sem autor/); assert.match(l.m, /Novo nome/); assert.doesNotMatch(l.m, /CIFRADO/);
  const [m] = await sql(`SELECT deltatv_mask_json('{"pix_key":"1","qr_code":"2","enc":"3","code_hash":"4","api_token":"5","name":"fica","frequency":"fica"}')::text AS v`);
  assert.deepEqual(JSON.parse(m.v), { pix_key: "[REDACTED]", qr_code: "[REDACTED]", enc: "[REDACTED]", code_hash: "[REDACTED]", api_token: "[REDACTED]", name: "fica", frequency: "fica" });
});
test("contar TVs por código usa o índice", async () => {
  const [i] = await sql(`SELECT i.indisvalid AS ok FROM pg_index i WHERE i.indexrelid = 'ix_activations_partner_code'::regclass`); assert.equal(i.ok, true);
});
test("limpeza: apaga só o que venceu e guarda o que o sistema ainda usa", async () => {
  const user = async () => (await db.AdminUser.create({ name: "Limpeza", email: `limp-${randomUUID().slice(0, 8)}@example.test`, passwordHash: "x", role: "superadmin" })).id; const u = await user(), target = await user();
  const session = async (days) => (await sql(`INSERT INTO auth_sessions (admin_user_id, refresh_hash, expires_at) VALUES (:u, :h, now() + :d * interval '1 day') RETURNING id`, { u, h: randomUUID().replace(/-/g, "").padEnd(64, "0"), d: days }))[0].id;
  const [old, recent, live, used] = [await session(-31), await session(-29), await session(5), await session(-400)];
  await sql(`INSERT INTO impersonation_grants (id, actor_id, target_id, session_id, reason, expires_at) VALUES (:id, :u, :target, :used, 'Suporte de teste', now())`, { id: randomUUID(), u, target, used });
  const mark = randomUUID(); const log = (action, days) => sql(`INSERT INTO audit_logs (actor_type, actor_id, action, entity_id, created_at) VALUES ('admin', :mark, :action, :d, now() - :d * interval '1 day')`, { mark, action, d: days });
  for (const [a, d] of [["request.begin", 200], ["request.complete", 200], ["request.begin", 170], ["record.sql.update", 400], ["record.sql.update", 300], ["partner.renew", 2000], ["pix.create", 2000]]) await log(a, d);
  const login = (role, outcome, partner, days) => sql(`INSERT INTO login_history (id, admin_user_id, user_email, role, outcome, partner_id, created_at) VALUES (gen_random_uuid(), :u, :mark, :role, :outcome, :partner, now() - :days * interval '1 day')`, { u, mark, role, outcome, partner, days });
  await login("partner", "success", randomUUID(), 900); await login("admin", "success", null, 900); await login("admin", "success", null, 100);
  const r = await cleanHistory({ batch: 1, gapMs: 0, rounds: 5000 }); assert.ok(r["sessões do painel vencidas"] >= 1);
  assert.deepEqual((await sql(`SELECT id FROM auth_sessions WHERE admin_user_id = :u`, { u })).map((x) => x.id).sort(), [recent, live, used].sort()); assert.ok(old);
  assert.deepEqual((await sql(`SELECT action || ':' || entity_id AS k FROM audit_logs WHERE actor_id = :mark ORDER BY 1`, { mark })).map((x) => x.k), ["partner.renew:2000", "pix.create:2000", "record.sql.update:300", "request.begin:170"]);
  assert.deepEqual((await sql(`SELECT role FROM login_history WHERE user_email = :mark ORDER BY role`, { mark })).map((x) => x.role), ["admin", "partner"]);
  assert.deepEqual(await cleanHistory({ gapMs: 0 }), {});
});
test("nenhum arquivo do servidor cita as tabelas do catálogo que foi apagado", () => {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "migrations" ? [] : walk(`${d}/${e.name}`)) : [`${d}/${e.name}`]));
  assert.deepEqual(walk("src").filter((f) => /\.(js|mjs)$/.test(f) && /\bcatalog_(imports|items|groups|series)\b/.test(fs.readFileSync(f, "utf8"))), []);
});
test("histórico do DNS: uma falha isolada não gera linha; queda e volta geram", async () => {
  const { recordHealthChanges } = await import("../../src/modules/provider-monitor/health-history.js");
  const p = (await db.Partner.create({ name: "Dns", slug: `dns-${randomUUID().slice(0, 8)}`, kind: "reseller", startsAt: new Date(), endsAt: new Date(Date.now() + 9e8) })).id;
  const id = (await db.PartnerProvider.create({ partnerId: p, name: "Um", baseUrl: `http://${randomUUID()}.example.test`, playlistTemplate: "{base}/get.php" })).id, two = (await db.PartnerProvider.create({ partnerId: p, name: "Dois", baseUrl: `http://${randomUUID()}.example.test`, playlistTemplate: "{base}/get.php" })).id;
  let t = Date.now() - 600_000; const go = async (...states) => { for (const state of states) await recordHealthChanges([{ providerId: id, state, latencyMs: 12.6, note: null, occurredAt: new Date(t += 1000) }]); };
  const seen = async (x = id) => (await sql(`SELECT state FROM provider_health_events WHERE provider_id = :x ORDER BY occurred_at`, { x })).map((r) => r.state);
  await go("checking", "healthy", "suspect", "checking", "healthy", "suspect", "checking", "healthy"); assert.deepEqual(await seen(), ["healthy"]);
  await go("slow", "healthy"); assert.deepEqual(await seen(), ["healthy", "slow", "healthy"]);
  await go("suspect", "down", "checking", "suspect", "down", "checking", "healthy"); assert.deepEqual((await seen()).slice(3), ["down", "checking", "down", "checking", "healthy"]);
  await recordHealthChanges([{ providerId: id, state: "healthy", occurredAt: new Date() }, { providerId: two, state: "down", note: "x".repeat(400), occurredAt: new Date() }]); assert.equal((await seen()).length, 8); assert.deepEqual(await seen(two), ["down"]);
  await recordHealthChanges([]);
});
test("o mesmo pagamento não quita dois pedidos; pendente não atrapalha", async () => {
  const mk = async () => (await db.Partner.create({ name: "Pag", slug: `pag-${randomUUID().slice(0, 8)}`, kind: "reseller", startsAt: new Date(), endsAt: new Date(Date.now() + 9e8) })).id; const p = await mk(), ref = randomUUID();
  const dup = (e) => (e.original?.code || e.parent?.code) === "23505";
  const w = (paid, col = "mp_payment_id") => sql(`INSERT INTO whatsapp_renewals (partner_id, phone, mac, client_name, months, amount_cents, status, webhook_secret, provider, ${col}, paid_at) VALUES (:p, '1', 'AA', 'C', 1, 100, :s, 'x', :v, :ref, ${paid ? "now()" : "NULL"}) RETURNING id`, { p, ref, s: paid ? "paid" : "pending", v: col === "mp_payment_id" ? "mercadopago" : "infinitepay" });
  for (const col of ["mp_payment_id", "ip_transaction_nsu"]) {
    await w(false, col); const [{ id }] = await w(false, col); await w(true, col); await assert.rejects(w(true, col), dup);
    await assert.rejects(sql(`UPDATE whatsapp_renewals SET status = 'paid', paid_at = now() WHERE id = :id`, { id }), dup);
  }
  const [i] = await sql(`SELECT indisunique AND indisvalid AS ok FROM pg_index WHERE indexrelid = 'ux_revenda_pro_orders_paid_ref'::regclass`); assert.equal(i.ok, true);
});
