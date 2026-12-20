/*
 * Saúde da DNS (Revenda Pro): detalhes extras sobre os servidores da conta.
 * Tudo filtrado pelo partnerId do token: só os servidores da própria conta.
 *  - resumo por servidor: ping/HTTP ao vivo, TVs usando, quedas e tempo fora do ar (24 h / 7 d), TVs desviadas
 *  - detalhe: gráfico hora a hora (24 h), dia a dia (30 d) e linha do tempo das ocorrências
 */
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { env } from "../../config/env.js";
import { readMetrics } from "../provider-monitor/monitor-snapshot.js";
import { MONITOR_SLOW_MS } from "../provider-monitor/monitor.service.js";

const q = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BAD = new Set(["down"]);

/** Soma do tempo fora do ar e número de quedas dentro de [since, now], a partir dos eventos de mudança de estado. */
export function outageStats(events, before, since, now = Date.now()) {
  // events em ordem crescente; before = último evento anterior à janela (estado no início)
  let downSince = before && BAD.has(before.state) ? since : null;
  let downMs = 0, falls = 0, lastFallAt = null, longestMs = 0;
  for (const e of events) {
    const t = new Date(e.occurredAt).getTime();
    if (t < since || t > now) continue;
    if (BAD.has(e.state)) {
      if (downSince == null) { downSince = t; falls += 1; lastFallAt = t; }
    } else if (downSince != null) {
      const span = t - downSince;
      downMs += span; longestMs = Math.max(longestMs, span); downSince = null;
    }
  }
  if (downSince != null) { const span = now - downSince; downMs += span; longestMs = Math.max(longestMs, span); }
  return { falls, downMinutes: Math.round(downMs / 60000), longestMinutes: Math.round(longestMs / 60000),
    lastFallAt: lastFallAt ? new Date(lastFallAt).toISOString() : null, downNow: downSince != null };
}

async function eventsFor(ids, sinceIso) {
  if (!ids.length) return { events: new Map(), before: new Map() };
  const [rows, prev] = await Promise.all([
    q(`SELECT provider_id AS "providerId", state, occurred_at AS "occurredAt" FROM provider_health_events
       WHERE provider_id IN (:ids) AND occurred_at >= CAST(:since AS timestamptz) ORDER BY occurred_at ASC`, { ids, since: sinceIso }),
    q(`SELECT DISTINCT ON (provider_id) provider_id AS "providerId", state, occurred_at AS "occurredAt" FROM provider_health_events
       WHERE provider_id IN (:ids) AND occurred_at < CAST(:since AS timestamptz) ORDER BY provider_id, occurred_at DESC`, { ids, since: sinceIso }),
  ]);
  const events = new Map();
  for (const r of rows) { if (!events.has(r.providerId)) events.set(r.providerId, []); events.get(r.providerId).push(r); }
  return { events, before: new Map(prev.map((r) => [r.providerId, r])) };
}

/** Extras para a lista: ao vivo, TVs e quedas. Nunca derruba a tela (cada parte falha sozinha). */
export async function dnsHealthExtras(partnerId, providerIds) {
  const ids = providerIds.filter(Boolean);
  if (!ids.length) return { byId: new Map(), totals: { tvs: 0, online: 0 } };
  const now = Date.now();
  const since7d = new Date(now - 7 * DAY);
  const [live, counters, tvs, diverted, ev, strip] = await Promise.all([
    readMetrics(ids, partnerId).catch(() => ({})),
    q(`SELECT provider_id AS "providerId", failures, successes, last_good_at AS "lastGoodAt" FROM provider_health WHERE provider_id IN (:ids)`, { ids }).catch(() => []),
    q(`SELECT a.provider_id AS "providerId", count(*)::int AS total,
         count(*) FILTER (WHERE d.last_seen_at >= now() - (:w * interval '1 second'))::int AS online
       FROM activations a JOIN partner_providers pp ON pp.id = a.provider_id AND pp.partner_id = :partnerId
       LEFT JOIN devices d ON d.id = a.device_id
       WHERE a.status = 'active' AND a.partner_id = :partnerId AND a.provider_id IN (:ids) GROUP BY a.provider_id`,
    { ids, partnerId, w: env.presenceWindowSeconds }).catch(() => []),
    q(`SELECT cf.original_provider_id AS "providerId", count(*)::int AS n FROM code_failovers cf
       JOIN partner_codes pc ON pc.id = cf.code_id AND pc.partner_id = :partnerId AND pc.deleted_at IS NULL
       WHERE cf.original_provider_id IN (:ids) AND cf.current_provider_id IS DISTINCT FROM cf.original_provider_id
       GROUP BY cf.original_provider_id`, { ids, partnerId }).catch(() => []),
    eventsFor(ids, since7d.toISOString()).catch(() => ({ events: new Map(), before: new Map() })),
    q(`SELECT provider_id AS "providerId", bucket, probes, ok_probes AS ok, slow_probes AS slow FROM provider_health_hourly
       WHERE provider_id IN (:ids) AND bucket >= date_trunc('hour', now()) - interval '23 hours'`, { ids }).catch(() => []),
  ]);
  // Faixa de 24 h (uma posição por hora): disponibilidade de cada hora, para a barrinha do cartão.
  const firstHour = Math.floor(now / HOUR) * HOUR - 23 * HOUR;
  const strips = new Map();
  for (const r of strip) {
    const i = Math.round((new Date(r.bucket).getTime() - firstHour) / HOUR);
    if (i < 0 || i > 23) continue;
    if (!strips.has(r.providerId)) strips.set(r.providerId, Array(24).fill(null));
    const probes = Number(r.probes) || 0;
    strips.get(r.providerId)[i] = probes ? { p: Math.round((1000 * Number(r.ok)) / probes) / 10, s: Math.round((100 * Number(r.slow)) / probes) } : null;
  }
  const cnt = new Map(counters.map((r) => [r.providerId, r]));
  const tv = new Map(tvs.map((r) => [r.providerId, r]));
  const div = new Map(diverted.map((r) => [r.providerId, r.n]));
  const byId = new Map();
  let total = 0, online = 0;
  for (const id of ids) {
    const list = ev.events.get(id) || [];
    const before = ev.before.get(id);
    // Estado no início da janela de 24 h: último evento antes dela (dos 7 d buscados) ou o anterior aos 7 d.
    const since24 = now - DAY;
    const before24 = [...list].reverse().find((e) => new Date(e.occurredAt).getTime() < since24) || before;
    const m = live[id] || null;
    const t = tv.get(id) || { total: 0, online: 0 };
    total += t.total; online += t.online;
    byId.set(id, {
      live: m ? { pingMs: m.pingMs, meanPingMs: m.meanPingMs, httpMs: m.httpMs, httpStatus: m.httpStatus, httpError: m.httpError, at: m.httpAt } : null,
      streak: cnt.get(id) ? { failures: cnt.get(id).failures, successes: cnt.get(id).successes } : null,
      tvs: t,
      divertedCodes: div.get(id) || 0,
      hours: strips.get(id) || Array(24).fill(null),
      hoursFrom: new Date(firstHour).toISOString(),
      outage24h: outageStats(list, before24, since24, now),
      outage7d: outageStats(list, before, now - 7 * DAY, now),
    });
  }
  return { byId, totals: { tvs: total, online }, slowMs: MONITOR_SLOW_MS };
}

/** Detalhe de um servidor (o chamador já confirmou que é da conta). */
export async function dnsHealthDetail(providerId) {
  const now = Date.now();
  const [hourly, daily, events, before] = await Promise.all([
    q(`SELECT bucket, probes, ok_probes AS ok, slow_probes AS slow, latency_total_ms AS "latencyTotal"
       FROM provider_health_hourly WHERE provider_id = :id AND bucket >= date_trunc('hour', now()) - interval '23 hours' ORDER BY bucket`, { id: providerId }),
    q(`SELECT date_trunc('day', bucket AT TIME ZONE 'America/Sao_Paulo') AS day, sum(probes)::int AS probes, sum(ok_probes)::int AS ok,
         sum(slow_probes)::int AS slow, sum(latency_total_ms)::bigint AS "latencyTotal"
       FROM provider_health_hourly WHERE provider_id = :id AND bucket >= now() - interval '30 days' GROUP BY 1 ORDER BY 1`, { id: providerId }),
    q(`SELECT state, latency_ms AS "latencyMs", note, occurred_at AS "occurredAt" FROM provider_health_events
       WHERE provider_id = :id AND occurred_at >= now() - interval '30 days' ORDER BY occurred_at ASC`, { id: providerId }),
    q(`SELECT state, occurred_at AS "occurredAt" FROM provider_health_events WHERE provider_id = :id AND occurred_at < now() - interval '30 days'
       ORDER BY occurred_at DESC LIMIT 1`, { id: providerId }),
  ]);
  const point = (r) => {
    const probes = Number(r.probes) || 0;
    const ok = Number(r.ok) || 0;
    return { probes, ok, slow: Number(r.slow) || 0,
      percent: probes ? Math.round((1000 * ok) / probes) / 10 : null,
      avgLatencyMs: probes ? Math.round(Number(r.latencyTotal) / probes) : null };
  };
  // 24 posições fixas (horas sem medição aparecem vazias no gráfico)
  const byHour = new Map(hourly.map((r) => [new Date(r.bucket).getTime(), r]));
  const firstHour = Math.floor(now / HOUR) * HOUR - 23 * HOUR;
  const hours = Array.from({ length: 24 }, (_, i) => {
    const at = firstHour + i * HOUR;
    const r = byHour.get(at);
    return { at: new Date(at).toISOString(), ...(r ? point(r) : { probes: 0, ok: 0, slow: 0, percent: null, avgLatencyMs: null }) };
  });
  const days = daily.map((r) => ({ day: new Date(r.day).toISOString().slice(0, 10), ...point(r) }));
  // Incidentes (quedas) com início, fim e duração
  const incidents = [];
  let open = before[0] && BAD.has(before[0].state) ? { startedAt: new Date(now - 30 * DAY).toISOString(), beforeWindow: true } : null;
  for (const e of events) {
    if (BAD.has(e.state)) { if (!open) open = { startedAt: e.occurredAt, note: e.note || null }; }
    else if (open) {
      incidents.push({ ...open, endedAt: e.occurredAt, minutes: Math.max(1, Math.round((new Date(e.occurredAt) - new Date(open.startedAt)) / 60000)) });
      open = null;
    }
  }
  if (open) incidents.push({ ...open, endedAt: null, minutes: Math.max(1, Math.round((now - new Date(open.startedAt)) / 60000)) });
  const lat = hours.filter((h) => h.avgLatencyMs != null).map((h) => h.avgLatencyMs);
  return {
    slowMs: MONITOR_SLOW_MS,
    hours, days,
    incidents: incidents.reverse().slice(0, 50),
    events: events.slice(-80).reverse(),
    latency24h: lat.length ? { min: Math.min(...lat), max: Math.max(...lat), avg: Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) } : null,
    outage24h: outageStats(events, [...events].reverse().find((e) => new Date(e.occurredAt).getTime() < now - DAY) || before[0], now - DAY, now),
    outage30d: outageStats(events, before[0], now - 30 * DAY, now),
  };
}
