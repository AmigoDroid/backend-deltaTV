#!/usr/bin/env node
// Emergência no terminal da VPS (se você mesmo ficar bloqueado e não conseguir abrir o painel):
//   npm run security:unblock -- 203.0.113.7     → libera esse IP (e a faixa IPv6 /64 dele)
//   npm run security:unblock -- all             → libera todos os bloqueios ativos
//   npm run security:unblock -- list            → mostra os bloqueios ativos
//   npm run security:unblock -- trust 203.0.113.7  → libera e coloca na lista de confiança
// O servidor recarrega os bloqueios em até 30 segundos (não precisa reiniciar).
import { QueryTypes } from "sequelize";
import { sequelize } from "../src/db/sequelize.js";

const [cmd, arg] = process.argv.slice(2);
const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
try {
  await sequelize.authenticate();
  if (!cmd || cmd === "list") {
    const rows = await q(`SELECT ip, reason, details->>'label' AS motivo, to_char(expires_at AT TIME ZONE 'America/Fortaleza','DD/MM HH24:MI') AS ate
      FROM security_blocks WHERE unblocked_at IS NULL AND expires_at > now() ORDER BY created_at DESC`);
    console.table(rows);
    if (!rows.length) console.log("Nenhum IP bloqueado.");
  } else if (cmd === "all") {
    const rows = await q(`UPDATE security_blocks SET unblocked_at = now(), updated_at = now() WHERE unblocked_at IS NULL AND expires_at > now() RETURNING ip`);
    console.log(`${rows.length} bloqueio(s) liberado(s).`);
  } else {
    const ip = cmd === "trust" ? arg : cmd;
    if (!ip) throw new Error("Informe o IP.");
    const rows = await q(`UPDATE security_blocks SET unblocked_at = now(), updated_at = now()
      WHERE unblocked_at IS NULL AND expires_at > now() AND CAST(ip AS inet) && CAST(:ip AS inet) RETURNING ip`, { ip });
    console.log(rows.length ? `Liberado: ${rows.map((r) => r.ip).join(", ")}` : "Esse IP não estava bloqueado.");
    if (cmd === "trust") {
      await q(`INSERT INTO security_allowlist (cidr, note) VALUES (:ip, 'Liberado pelo terminal') ON CONFLICT (cidr) DO NOTHING RETURNING id`, { ip });
      console.log(`${ip} agora está na lista de confiança (nunca será bloqueado).`);
    }
  }
  console.log("O servidor aplica em até 30 segundos.");
} catch (err) {
  console.error("Erro:", err.message);
  process.exitCode = 1;
} finally {
  await sequelize.close();
}
