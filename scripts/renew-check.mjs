/*
 * Diagnóstico das renovações pagas (WhatsApp, TV e "Cobrar na TV"): o que aconteceu com o vencimento no DeltaTV e com a
 * linha no painel IPTV, e se o DNS da TV tem o "link de renovação" configurado no gerador. Não mostra usuário, senha nem token.
 *   node scripts/renew-check.mjs                 → últimas 10 renovações pagas
 *   node scripts/renew-check.mjs --retry <id>    → tenta de novo renovar a linha no painel IPTV (não cobra, não mexe no vencimento)
 */
const { sequelize } = await import("../src/db/sequelize.js");
const { decryptSecret } = await import("../src/shared/crypto.js");
const { renewConfigOf } = await import("../src/modules/revenda-pro/panel-renew.types.js");
const renew = await import("../src/modules/whatsapp/renew.service.js");
const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: "SELECT" });

const at = process.argv.indexOf("--retry");
if (at > 0) {
  const id = process.argv[at + 1] || "";
  if (!/^[0-9a-f-]{36}$/i.test(id)) { console.log("Informe o id da renovação: node scripts/renew-check.mjs --retry <id>"); process.exit(1); }
  try {
    const r = await renew.retryPanelLine(id);
    console.log(r.status === "renewed" ? (r.already ? "A linha já estava renovada." : "Linha renovada no painel IPTV.") : `Não renovou: ${r.reason || r.status}`);
  } catch (e) { console.log(`Erro: ${e.message}`); }
  process.exit(0);
}

const rows = await q(`SELECT r.id, r.channel, r.provider, r.months, r.amount_cents AS cents, r.paid_at AS "paidAt", r.client_name AS name,
    upper(trim(r.mac)) AS mac, to_char(r.renewed_until, 'DD/MM/YYYY') AS until, r.line_status AS "lineStatus", r.line_error AS "lineError",
    r.partner_id AS "partnerId", p.name AS revenda
  FROM whatsapp_renewals r JOIN partners p ON p.id = r.partner_id
  WHERE r.status = 'paid' ORDER BY r.paid_at DESC NULLS LAST LIMIT 10`);
const ORIGEM = { whatsapp: "WhatsApp", app: "TV (cliente)", panel: "Cobrar na TV" };
for (const r of rows) {
  console.log(`■ ${r.id}`);
  console.log(`  ${r.revenda} · ${r.name || "cliente"} · ${r.mac || "sem MAC"} · ${ORIGEM[r.channel] || r.channel} · ${r.provider}`);
  console.log(`  pago em ${r.paidAt ? new Date(r.paidAt).toLocaleString("pt-BR", { timeZone: "America/Fortaleza" }) : "?"} · ${r.months} mês(es) · R$ ${(r.cents / 100).toFixed(2).replace(".", ",")}`);
  console.log(`  vencimento no DeltaTV: ${r.until ? `renovado até ${r.until}` : "NÃO renovado (cliente sem cadastro?)"}`);
  console.log(`  linha no painel IPTV: ${r.lineStatus === "renewed" ? "renovada" : `${r.lineStatus === "failed" ? "FALHOU" : "NÃO renovada (manual)"} → ${r.lineError || "sem motivo registrado"}`}`);
  if (r.mac) {
    const [a] = await q(`SELECT a.provider_id AS "providerId", pp.name AS dns, a.credentials_enc IS NOT NULL AS "hasCreds", g.config_enc AS cfg, g.enabled
      FROM activations a LEFT JOIN partner_providers pp ON pp.id = a.provider_id
      LEFT JOIN trial_generators g ON g.provider_id = a.provider_id AND g.partner_id = a.partner_id
      WHERE a.partner_id = :partnerId AND upper(trim(a.mac)) = :mac AND a.status <> 'revoked' ORDER BY a.activated_at DESC LIMIT 1`,
    { partnerId: r.partnerId, mac: r.mac }).catch(() => []);
    if (!a) console.log("  TV: sem ativação desta revenda com este MAC");
    else {
      let cfg = {};
      try { cfg = a.cfg ? JSON.parse(decryptSecret(a.cfg)) : {}; } catch { /* */ }
      const rc = renewConfigOf(cfg);
      let host = "";
      try { host = rc ? new URL(String(rc.url).replace(/\{[a-z]+\}/g, "x")).host : ""; } catch { /* */ }
      console.log(`  TV: DNS ${a.dns || "?"} · usuário da lista salvo: ${a.hasCreds ? "sim" : "NÃO"} · gerador: ${a.cfg ? (a.enabled ? "ligado" : "desligado") : "NÃO configurado"} · renovação no painel: ${rc ? `sim (${rc.type}, ${host})` : "NÃO configurado"}`);
    }
  }
  if (r.lineStatus !== "renewed") console.log(`  → depois de corrigir: node scripts/renew-check.mjs --retry ${r.id}`);
  console.log("");
}
if (!rows.length) console.log("Nenhuma renovação paga ainda.");
process.exit(0);
