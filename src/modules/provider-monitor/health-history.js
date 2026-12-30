/**
 * Histórico de mudanças do DNS (provider_health_events). Só guarda mudança confirmada.
 * O monitor passa por "suspect" (falhou uma vez) e "checking" (respondeu uma vez) a cada piscada; gravar isso enchia a tabela
 * (até 3 linhas por piscada). As piscadas continuam contadas em provider_health_hourly.
 * Exceção: "checking" logo depois de uma queda é gravado, porque marca a hora em que o DNS voltou a responder.
 * Compara com a última linha gravada no banco, então vale mesmo depois de reiniciar.
 */
import { sequelize } from "../../db/sequelize.js";

export async function recordHealthChanges(rows) {
  if (!rows.length) return;
  const list = rows.map((r) => ({ provider_id: r.providerId, state: r.state, latency_ms: r.latencyMs == null ? null : Math.round(r.latencyMs), note: r.note == null ? null : String(r.note).slice(0, 220), occurred_at: r.occurredAt }));
  await sequelize.query(`INSERT INTO provider_health_events (provider_id, state, latency_ms, note, occurred_at)
    SELECT n.provider_id, n.state, n.latency_ms, n.note, n.occurred_at
      FROM jsonb_to_recordset(CAST(:list AS jsonb)) AS n(provider_id uuid, state text, latency_ms integer, note text, occurred_at timestamptz)
      LEFT JOIN LATERAL (SELECT e.state FROM provider_health_events e WHERE e.provider_id = n.provider_id ORDER BY e.occurred_at DESC LIMIT 1) last ON true
     WHERE (n.state IN ('healthy', 'slow', 'down') AND last.state IS DISTINCT FROM n.state) OR (n.state = 'checking' AND last.state = 'down')`,
  { replacements: { list: JSON.stringify(list) } });
}
