/**
 * Limpeza diária do histórico que só crescia. Apaga aos poucos, para não travar o banco.
 *  - sessões vencidas há mais de 30 dias (já não servem para entrar);
 *  - "request.begin/complete": duas linhas por clique do Superadmin, guardadas por 6 meses;
 *  - "record.sql.*" (antes e depois de cada linha mudada): 12 meses;
 *  - logins: 12 meses, menos os que ligam um usuário à revenda de origem (portal-accounts.service.js depende deles).
 * As outras ações da auditoria (criar, renovar, apagar, pagar...) NÃO são apagadas.
 */
import { QueryTypes } from "sequelize";
import { sequelize } from "../db/sequelize.js";

export const HISTORY_RULES = [
  { name: "sessões do painel vencidas", table: "auth_sessions", where: `t.expires_at < now() - interval '30 days' AND NOT EXISTS (SELECT 1 FROM impersonation_grants g WHERE g.session_id = t.id)` },
  { name: "sessões de TV vencidas", table: "device_sessions", where: `t.expires_at < now() - interval '30 days'` },
  { name: "acessos temporários de aparelho vencidos", table: "device_scoped_sessions", where: `t.expires_at < now() - interval '30 days'` },
  { name: "cliques do Superadmin com mais de 6 meses", table: "audit_logs", where: `t.created_at < now() - interval '6 months' AND t.action IN ('request.begin', 'request.complete')` },
  { name: "linhas alteradas com mais de 12 meses", table: "audit_logs", where: `t.created_at < now() - interval '12 months' AND t.action LIKE 'record.sql.%'` },
  { name: "logins com mais de 12 meses", table: "login_history", where: `t.created_at < now() - interval '12 months' AND NOT (t.role = 'partner' AND t.outcome = 'success' AND t.partner_id IS NOT NULL)` },
];
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** Devolve { nome: quantas linhas saíram }. `rounds` limita o trabalho de cada dia; o resto fica para o dia seguinte. */
export async function cleanHistory({ batch = 1000, rounds = 100, gapMs = 100 } = {}) {
  const out = {};
  for (const { name, table, where } of HISTORY_RULES) {
    let total = 0;
    for (let i = 0; i < rounds; i += 1) {
      const rows = await sequelize.query(`DELETE FROM ${table} WHERE id IN (SELECT t.id FROM ${table} t WHERE ${where} LIMIT :batch FOR UPDATE OF t SKIP LOCKED) RETURNING 1`, { replacements: { batch }, type: QueryTypes.SELECT });
      total += rows.length;
      if (rows.length < batch) break;
      await pause(gapMs);
    }
    if (total) out[name] = total;
  }
  return out;
}
