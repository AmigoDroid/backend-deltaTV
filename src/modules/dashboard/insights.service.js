/*
 * Dados da tela "Início" (Central de comando) do painel admin.
 * Tudo agregado no PostgreSQL e guardado em cache curto, para a tela poder atualizar
 * sozinha sem pesar no banco. Nada aqui expõe senha/usuário de lista ou contatos de
 * revendas: só contagens, nomes de redes e o MAC (que não é segredo).
 */
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/models/index.js";
import { readHostMetrics } from "../system/metrics.js";

const TZ = "America/Sao_Paulo";
const CACHE_MS = 30000;
let cache = null;
let cacheUntil = 0;
let pending = null;

const q = (sql, replacements = {}) => sequelize.query(sql, { type: QueryTypes.SELECT, replacements });
const n = (v) => Number(v || 0);
// Uma parte com erro (tabela ausente numa instalação antiga, por exemplo) não derruba a tela inteira.
const safe = (p, fallback) => p.catch(() => fallback);

export function invalidateInsights() { cache = null; cacheUntil = 0; }

export async function loadInsights() {
  if (cache && cacheUntil > Date.now()) return cache;
  if (pending) return pending;
  pending = computeInsights()
    .then((data) => { cache = data; cacheUntil = Date.now() + CACHE_MS; return data; })
    .finally(() => { pending = null; });
  return pending;
}

async function series30() {
  const rows = await q(`
    WITH days AS (
      SELECT generate_series((now() AT TIME ZONE :tz)::date - 29, (now() AT TIME ZONE :tz)::date, interval '1 day')::date AS d
    )
    SELECT to_char(d, 'YYYY-MM-DD') AS day,
      (SELECT count(DISTINCT a.device_id) FROM activations a
        WHERE a.activated_at < ((d + 1)::timestamp AT TIME ZONE :tz)
          AND (a.revoked_at IS NULL OR a.revoked_at >= ((d + 1)::timestamp AT TIME ZONE :tz)))::integer AS active,
      (SELECT count(*) FROM activations a
        WHERE a.activated_at >= (d::timestamp AT TIME ZONE :tz)
          AND a.activated_at < ((d + 1)::timestamp AT TIME ZONE :tz))::integer AS activations
    FROM days ORDER BY d`, { tz: TZ });
  return rows.map((r) => ({ day: r.day, active: n(r.active), activations: n(r.activations) }));
}

async function revenue12() {
  const rows = await q(`
    WITH months AS (
      SELECT generate_series(date_trunc('month', now() AT TIME ZONE :tz) - interval '11 months',
                             date_trunc('month', now() AT TIME ZONE :tz), interval '1 month') AS m
    ), pay AS (
      SELECT date_trunc('month', p.paid_at AT TIME ZONE :tz) AS m, sum(p.amount_cents) AS c FROM payments p
      WHERE p.status = 'confirmed' AND p.paid_at >= (date_trunc('month', now() AT TIME ZONE :tz) - interval '11 months') AT TIME ZONE :tz
        AND NOT EXISTS (SELECT 1 FROM pix_charges pc WHERE pc.payment_id = p.id AND pc.status = 'refunded')
      GROUP BY 1
    ), pix AS (
      SELECT date_trunc('month', paid_at AT TIME ZONE :tz) AS m, sum(amount_cents) AS c FROM pix_charges
      WHERE status = 'paid' AND purpose IN ('stock','credit','license')
        AND paid_at >= (date_trunc('month', now() AT TIME ZONE :tz) - interval '11 months') AT TIME ZONE :tz
      GROUP BY 1
    )
    SELECT to_char(months.m, 'YYYY-MM') AS month, (COALESCE(pay.c, 0) + COALESCE(pix.c, 0))::bigint AS cents
    FROM months LEFT JOIN pay ON pay.m = months.m LEFT JOIN pix ON pix.m = months.m ORDER BY months.m`, { tz: TZ });
  const methods = await q(`
    SELECT method, sum(c)::bigint AS cents FROM (
      SELECT COALESCE(NULLIF(lower(p.method), ''), 'outro') AS method, p.amount_cents AS c FROM payments p
      WHERE p.status = 'confirmed' AND p.paid_at >= date_trunc('month', now() AT TIME ZONE :tz) AT TIME ZONE :tz
        AND NOT EXISTS (SELECT 1 FROM pix_charges pc WHERE pc.payment_id = p.id AND pc.status = 'refunded')
      UNION ALL
      SELECT 'pix', amount_cents FROM pix_charges
      WHERE status = 'paid' AND purpose IN ('stock','credit','license')
        AND paid_at >= date_trunc('month', now() AT TIME ZONE :tz) AT TIME ZONE :tz
    ) t GROUP BY method ORDER BY 2 DESC`, { tz: TZ });
  return {
    months: rows.map((r) => ({ month: r.month, cents: n(r.cents) })),
    methods: methods.map((r) => ({ method: r.method, cents: n(r.cents) })),
  };
}

async function platforms() {
  const rows = await q(`
    SELECT COALESCE(NULLIF(lower(d.platform), ''), 'outro') AS platform, count(DISTINCT d.id)::integer AS total
    FROM devices d JOIN activations a ON a.device_id = d.id
    WHERE a.revoked_at IS NULL AND a.status <> 'revoked'
    GROUP BY 1 ORDER BY 2 DESC`);
  return rows.map((r) => ({ platform: r.platform, total: n(r.total) }));
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return ""; }
}

async function dnsHealth() {
  const rows = await q(`
    SELECT pp.id, pp.name, pp.base_url AS "baseUrl", ph.state, ph.latency_ms AS "latencyMs",
      ph.last_good_at AS "lastGoodAt", ph.last_checked_at AS "lastCheckedAt", p.name AS network
    FROM partner_providers pp
    JOIN provider_health ph ON ph.provider_id = pp.id
    LEFT JOIN partners p ON p.id = pp.partner_id
    WHERE pp.deleted_at IS NULL AND COALESCE(pp.status, 'active') <> 'deleted'
    ORDER BY pp.created_at`);
  const counts = { healthy: 0, slow: 0, down: 0, other: 0 };
  let latencySum = 0;
  let latencyN = 0;
  for (const r of rows) {
    if (counts[r.state] !== undefined) counts[r.state] += 1; else counts.other += 1;
    if ((r.state === "healthy" || r.state === "slow") && r.latencyMs != null) { latencySum += n(r.latencyMs); latencyN += 1; }
  }
  const rank = { down: 0, slow: 1 };
  const problems = rows.filter((r) => r.state === "down" || r.state === "slow")
    .sort((a, b) => (rank[a.state] - rank[b.state]) || n(b.latencyMs) - n(a.latencyMs))
    .slice(0, 6)
    .map((r) => ({ id: r.id, name: r.name, host: hostOf(r.baseUrl), network: r.network, state: r.state,
      latencyMs: r.latencyMs == null ? null : n(r.latencyMs), lastGoodAt: r.lastGoodAt }));
  return {
    total: rows.length, ...counts,
    avgLatencyMs: latencyN ? Math.round(latencySum / latencyN) : null,
    upPercent: rows.length ? Math.round(((counts.healthy + counts.slow) / rows.length) * 1000) / 10 : null,
    cells: rows.slice(0, 240).map((r) => r.state),
    problems,
  };
}

async function topNetworks() {
  const rows = await q(`
    SELECT p.id, p.name, p.status, p.status_reason AS "statusReason", p.ends_at AS "endsAt", p.kind,
      count(DISTINCT a.device_id) FILTER (WHERE a.revoked_at IS NULL AND a.status <> 'revoked')::integer AS tvs,
      count(DISTINCT a.device_id) FILTER (WHERE a.revoked_at IS NULL AND a.status <> 'revoked' AND a.activated_at >= now() - interval '30 days')::integer AS "new30",
      (SELECT count(*) FROM partners c WHERE c.parent_partner_id = p.id AND c.status <> 'deleted')::integer AS children,
      (SELECT count(*) FROM partner_providers pp JOIN provider_health ph ON ph.provider_id = pp.id
        WHERE pp.partner_id = p.id AND pp.deleted_at IS NULL AND ph.state = 'down')::integer AS "dnsDown",
      (SELECT count(*) FROM invoices i WHERE i.partner_id = p.id AND i.status IN ('open','partial','overdue')
        AND i.due_date < (now() AT TIME ZONE :tz)::date)::integer AS overdue,
      ((SELECT COALESCE(sum(pay.amount_cents), 0) FROM payments pay JOIN invoices i ON i.id = pay.invoice_id
         WHERE i.partner_id = p.id AND pay.status = 'confirmed' AND pay.paid_at >= now() - interval '30 days')
       + (SELECT COALESCE(sum(pc.amount_cents), 0) FROM pix_charges pc
         WHERE pc.partner_id = p.id AND pc.status = 'paid' AND pc.purpose IN ('stock','credit','license')
           AND pc.paid_at >= now() - interval '30 days'))::bigint AS "revenue30Cents"
    FROM partners p LEFT JOIN activations a ON a.partner_id = p.id
    WHERE p.status <> 'deleted'
    GROUP BY p.id ORDER BY tvs DESC, p.name LIMIT 6`, { tz: TZ });
  return rows.map((r) => {
    const tvs = n(r.tvs);
    const added = n(r.new30);
    const before = tvs - added;
    return {
      id: r.id, name: r.name, status: r.status, statusReason: r.statusReason, endsAt: r.endsAt, kind: r.kind,
      tvs, new30: added, growthPercent: before > 0 ? Math.round((added / before) * 1000) / 10 : (added ? 100 : 0),
      children: n(r.children), dnsDown: n(r.dnsDown), overdue: n(r.overdue), revenue30Cents: n(r.revenue30Cents),
    };
  });
}

async function trials() {
  const [row] = await q(`
    SELECT
      (SELECT count(*) FROM whatsapp_chats WHERE created_at >= now() - interval '30 days')::integer AS chats,
      (SELECT count(*) FROM whatsapp_chats WHERE wants_attendant_at IS NOT NULL AND wants_attendant_at >= now() - interval '1 day')::integer AS "waitingAttendant",
      (SELECT count(*) FROM whatsapp_bots WHERE enabled AND status = 'connected')::integer AS "botsConnected",
      count(*) FILTER (WHERE tg.source = 'whatsapp')::integer AS "waAsked",
      count(*) FILTER (WHERE tg.source = 'whatsapp' AND tg.status = 'ok')::integer AS "waGenerated",
      count(*) FILTER (WHERE tg.source = 'whatsapp' AND tg.status = 'ok' AND EXISTS (
        SELECT 1 FROM reseller_clients rc WHERE rc.partner_id = tg.partner_id AND rc.mac = tg.mac AND rc.trial_converted_at IS NOT NULL))::integer AS "waConverted",
      count(*) FILTER (WHERE tg.status = 'ok')::integer AS generated,
      count(*) FILTER (WHERE tg.status = 'ok' AND EXISTS (
        SELECT 1 FROM reseller_clients rc WHERE rc.partner_id = tg.partner_id AND rc.mac = tg.mac AND rc.trial_converted_at IS NOT NULL))::integer AS converted,
      count(*) FILTER (WHERE tg.status = 'error')::integer AS failed,
      count(*) FILTER (WHERE tg.status = 'error' AND tg.error ~* '(rede|network|\\mip\\M)')::integer AS "failedNetworkLimit",
      count(DISTINCT tg.provider_id) FILTER (WHERE tg.status = 'error' AND tg.error ~* '(rede|network|\\mip\\M)')::integer AS "panelsLimiting"
    FROM trial_generations tg
    WHERE NOT tg.is_check AND tg.created_at >= now() - interval '30 days'`);
  const out = {};
  for (const [k, v] of Object.entries(row || {})) out[k] = n(v);
  return out;
}

async function expiring7() {
  const rows = await q(`
    WITH days AS (SELECT generate_series((now() AT TIME ZONE :tz)::date, (now() AT TIME ZONE :tz)::date + 6, interval '1 day')::date AS d)
    SELECT to_char(d, 'YYYY-MM-DD') AS day,
      (SELECT count(*) FROM licenses l WHERE l.status = 'active'
        AND l.expires_at >= (d::timestamp AT TIME ZONE :tz) AND l.expires_at < ((d + 1)::timestamp AT TIME ZONE :tz))::integer AS licenses,
      (SELECT count(*) FROM reseller_clients rc WHERE NOT rc.is_trial AND rc.due_date = d)::integer AS clients
    FROM days ORDER BY d`, { tz: TZ });
  return rows.map((r) => ({ day: r.day, licenses: n(r.licenses), clients: n(r.clients), total: n(r.licenses) + n(r.clients) }));
}

async function security() {
  const [row] = await q(`
    SELECT count(*) FILTER (WHERE unblocked_at IS NULL AND (expires_at IS NULL OR expires_at > now()))::integer AS active,
      count(*) FILTER (WHERE created_at >= now() - interval '6 hours')::integer AS "last6h"
    FROM security_blocks`);
  return { active: n(row?.active), last6h: n(row?.last6h) };
}

async function pingEvolution() {
  const url = (process.env.EVOLUTION_API_URL || "").replace(/\/+$/, "");
  if (!url) return { state: "off" };
  const started = Date.now();
  try {
    const res = await fetch(url + "/", { signal: AbortSignal.timeout(2500) });
    return { state: res.status < 500 ? "ok" : "down", latencyMs: Date.now() - started };
  } catch {
    return { state: "down" };
  }
}

async function services(dns, sec, wa) {
  const started = Date.now();
  let db = { state: "ok" };
  try { await sequelize.query("SELECT 1"); db.latencyMs = Date.now() - started; } catch { db = { state: "down" }; }
  const [evolution] = await Promise.all([pingEvolution()]);
  let host = null;
  try {
    const m = readHostMetrics();
    host = {
      cpuPercent: m.cpu?.percent ?? null, cores: m.cpu?.cores ?? null, load1: m.cpu?.load1 ?? null,
      memoryPercent: m.memory?.total ? Math.round((m.memory.used / m.memory.total) * 100) : null,
      diskPercent: m.storage?.total ? Math.round((m.storage.used / m.storage.total) * 100) : null,
      uptimeSeconds: m.uptimeSeconds, apiUptimeSeconds: m.node?.uptimeSeconds,
    };
  } catch { /* métrica do host é opcional */ }
  return {
    api: { state: "ok", uptimeSeconds: Math.floor(process.uptime()) },
    database: db,
    whatsapp: { ...evolution, botsConnected: wa?.botsConnected ?? 0 },
    dns: { state: dns.down ? "down" : dns.slow ? "slow" : "ok", up: dns.healthy + dns.slow, total: dns.total },
    security: { state: "ok", ...sec },
    host,
  };
}

async function feed() {
  const parts = await Promise.all([
    safe(q(`SELECT 'activation' AS type, a.activated_at AS at, a.mac, p.name AS who FROM activations a
      LEFT JOIN partners p ON p.id = a.partner_id ORDER BY a.activated_at DESC LIMIT 6`), []),
    safe(q(`SELECT 'payment' AS type, pay.paid_at AS at, pay.amount_cents AS cents, p.name AS who, pay.method FROM payments pay
      LEFT JOIN invoices i ON i.id = pay.invoice_id LEFT JOIN partners p ON p.id = i.partner_id
      WHERE pay.status = 'confirmed' AND pay.paid_at IS NOT NULL ORDER BY pay.paid_at DESC LIMIT 5`), []),
    safe(q(`SELECT 'pix' AS type, pc.paid_at AS at, pc.amount_cents AS cents, p.name AS who FROM pix_charges pc
      LEFT JOIN partners p ON p.id = pc.partner_id
      WHERE pc.status = 'paid' AND pc.purpose IN ('stock','credit','license') ORDER BY pc.paid_at DESC LIMIT 5`), []),
    safe(q(`SELECT CASE WHEN tg.status = 'ok' THEN 'trial' ELSE 'trial-failed' END AS type, tg.created_at AS at,
      tg.source, p.name AS who FROM trial_generations tg LEFT JOIN partners p ON p.id = tg.partner_id
      WHERE NOT tg.is_check ORDER BY tg.created_at DESC LIMIT 5`), []),
    safe(q(`SELECT 'block' AS type, created_at AS at, ip FROM security_blocks ORDER BY created_at DESC LIMIT 4`), []),
    safe(q(`SELECT CASE WHEN e.state = 'down' THEN 'dns-down' ELSE 'dns-up' END AS type, e.occurred_at AS at, pp.name
      FROM provider_health_events e JOIN partner_providers pp ON pp.id = e.provider_id
      WHERE e.state IN ('down', 'healthy') ORDER BY e.occurred_at DESC LIMIT 5`), []),
    safe(q(`SELECT 'partner' AS type, created_at AS at, name AS who FROM partners WHERE status <> 'deleted'
      ORDER BY created_at DESC LIMIT 3`), []),
  ]);
  return parts.flat().filter((e) => e.at)
    .sort((a, b) => new Date(b.at) - new Date(a.at))
    .slice(0, 9)
    .map((e) => ({ ...e, cents: e.cents == null ? undefined : n(e.cents) }));
}

async function computeInsights() {
  const [s30, revenue, plats, dns, top, tr, exp, sec, events] = await Promise.all([
    safe(series30(), []),
    safe(revenue12(), { months: [], methods: [] }),
    safe(platforms(), []),
    safe(dnsHealth(), { total: 0, healthy: 0, slow: 0, down: 0, other: 0, avgLatencyMs: null, upPercent: null, cells: [], problems: [] }),
    safe(topNetworks(), []),
    safe(trials(), {}),
    safe(expiring7(), []),
    safe(security(), { active: 0, last6h: 0 }),
    safe(feed(), []),
  ]);
  return {
    generatedAt: new Date().toISOString(),
    series30: s30,
    revenue,
    platforms: plats,
    dns,
    topNetworks: top,
    trials: tr,
    expiring7: exp,
    services: await safe(services(dns, sec, tr), null),
    feed: events,
  };
}

// Exposto para os testes conferirem cada consulta sem o "safe" esconder erro.
export const _parts = { series30, revenue12, platforms, dnsHealth, topNetworks, trials, expiring7, security, feed };
