/*
 * Diagnóstico do WhatsApp do Revenda Pro: para cada número, de quem é, se o bot está ligado, o estado no banco,
 * o estado REAL na Evolution e para onde a Evolution manda as mensagens. Não mostra segredos.
 *   node scripts/whatsapp-check.mjs          → só mostra
 *   node scripts/whatsapp-check.mjs --fix    → corrige o estado, reaponta o webhook e reinicia o número que estiver travado
 */
const { sequelize } = await import("../src/db/sequelize.js");
const evo = await import("../src/modules/whatsapp/evolution.client.js");
const bot = await import("../src/modules/whatsapp/bot.service.js");
const fix = process.argv.includes("--fix");
const rows = await sequelize.query(`SELECT b.id, b.instance_name AS "instanceName", b.webhook_secret AS secret, b.status, b.enabled, b.phone,
  b.partner_id AS "partnerId", b.last_event_at AS "lastEventAt", (SELECT max(last_in_at) FROM whatsapp_chats c WHERE c.bot_id = b.id) AS "lastMessageAt", p.name AS revenda FROM whatsapp_bots b JOIN partners p ON p.id = b.partner_id ORDER BY p.name`, { type: "SELECT" });
const expected = (b) => `${evo.webhookBase()}/api/v1/whatsapp/webhook/${b.id}/`;
console.log(`Evolution configurada: ${evo.evolutionConfigured() ? "sim" : "NÃO (falta EVOLUTION_API_URL/EVOLUTION_API_KEY no .env)"}`);
const v = await evo.version();
console.log(`Versão da Evolution: ${v || "não informada"}${evo.goesDeaf(v) ? "  ← TROQUE pela 2.3.8: nesta versão o número para de receber mensagens mesmo conectado (deploy/evolution/LEIA-ME.md)" : ""}`);
console.log(`Endereço público para o webhook: ${evo.webhookBase()}\n`);
for (const b of rows) {
  const state = await evo.connectionState(b.instanceName).catch((e) => `erro: ${e.message}`);
  const hook = await evo.findWebhook(b.instanceName).catch(() => null);
  const alive = state === "open" ? await evo.socketAlive(b.instanceName, b.phone) : null;
  const hookOk = hook?.url?.startsWith(expected(b)) && hook?.url?.endsWith(b.secret);
  const since = (d) => (d ? `${Math.round((Date.now() - new Date(d)) / 60000)} min atrás` : "nunca");
  console.log(`■ ${b.revenda} (${b.phone || "sem número"})`);
  console.log(`  bot ligado: ${b.enabled ? "sim" : "NÃO"} · banco: ${b.status} · Evolution: ${state}${alive === false ? " (TRAVADA: não recebe mensagens)" : alive ? " (respondendo)" : ""} · último sinal: ${since(b.lastEventAt)} · última mensagem de cliente: ${since(b.lastMessageAt)}`);
  console.log(`  webhook: ${hook?.url ? (hookOk ? "certo" : `ERRADO → ${hook.url.replace(/\/[0-9a-f]{20,}$/i, "/***")}`) : "NÃO CONFIGURADO"}${hook && hook.enabled === false ? " (desligado)" : ""}`);
  if (fix) console.log(`  → corrigido: ${await bot.syncBot(b, { checkSocket: true })}`);
}
if (!rows.length) console.log("Nenhum número cadastrado.");
if (!fix) console.log("\nPara corrigir estado e webhook: node scripts/whatsapp-check.mjs --fix");
process.exit(0);
