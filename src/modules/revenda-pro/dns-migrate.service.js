/*
 * Migrar TVs de um DNS para outro (Revenda Pro → Saúde da DNS).
 *
 * Como a TV escolhe o servidor: a ativação guarda o DNS "de origem" (activations.provider_id) e o código dela define
 * quais DNS são permitidos (partner_codes.provider_id + code_server_pools). O resolvedor só entrega DNS que estão no
 * conjunto do código; por isso:
 *  - "Mover tudo": troca o DNS nos códigos que usam o de origem E nas TVs. Novas ativações por esses códigos já nascem no destino.
 *  - "Escolher TVs": move só as TVs cujo código já permite o DNS de destino (ou que não têm código). As demais são
 *    informadas, para não "voltarem sozinhas" para o DNS antigo.
 * As contas (usuário/senha) não mudam: o destino precisa aceitar as mesmas contas (mesmo painel com outro endereço).
 * Antes de mover, uma amostra de contas é testada no destino.
 * As TVs recebem o aviso "dns-changed" (o mesmo de quando o endereço de um DNS é editado) e buscam a rota nova na hora.
 */
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { PartnerCode, PartnerProvider } from "../../db/models/index.js";
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { decryptSecret } from "../../shared/crypto.js";
import { probeCredentials } from "../providers/provider.service.js";
import { invalidateServerPools, serversForCode } from "../provider-monitor/code-pool.service.js";
import { clearResolutionCache } from "../provider-monitor/resolve.service.js";
import { clearXtreamCache } from "../xtream/xtream.client.js";

const q = (sql, replacements, transaction) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });
const SAMPLE = 5;
// TVs que dá para migrar: ativas, com conta Xtream do parceiro (não lista própria por URL).
const ELIGIBLE = `a.partner_id = :partnerId AND a.provider_id = :fromId AND a.status = 'active'
  AND a.playlist_url_enc IS NULL AND a.credentials_enc IS NOT NULL`;

async function pair(partnerId, fromId, toId) {
  const rows = await PartnerProvider.findAll({ where: { partnerId, deletedAt: null }, attributes: ["id", "name", "baseUrl", "status"], raw: true });
  const from = rows.find((r) => r.id === fromId);
  if (!from) throw new AppError(404, "NOT_FOUND", "DNS de origem não encontrado.");
  if (toId === undefined) return { from, others: rows.filter((r) => r.id !== fromId) };
  const to = rows.find((r) => r.id === toId);
  if (!to) throw new AppError(404, "NOT_FOUND", "DNS de destino não encontrado.");
  if (to.id === from.id) throw new AppError(422, "SAME_DNS", "Escolha um DNS de destino diferente do de origem.");
  if (to.status !== "active") throw new AppError(409, "DNS_INACTIVE", "O DNS de destino está desativado. Ative-o em “DNS e códigos”.");
  return { from, to };
}

async function healthOf(id) {
  const [h] = await q(`SELECT state, latency_ms AS "latencyMs", last_checked_at AS "lastCheckedAt" FROM provider_health WHERE provider_id = :id`, { id });
  return h || { state: "unknown" };
}

/** Testa até SAMPLE contas no destino (de preferência as das TVs vistas por último). Nunca devolve usuário/senha. */
async function sampleCredentials(partnerId, fromId, to, activationIds = null, codeIds = null) {
  const rows = await q(`SELECT a.credentials_enc AS enc FROM activations a LEFT JOIN devices d ON d.id = a.device_id
    WHERE ${ELIGIBLE} ${activationIds ? "AND a.id IN (:ids)" : ""} ${codeIds ? "AND a.partner_code_id IN (:codeIds)" : ""}
    ORDER BY d.last_seen_at DESC NULLS LAST LIMIT ${SAMPLE * 2}`, { partnerId, fromId, ids: activationIds || [], codeIds: codeIds || [] });
  const seen = new Set();
  const creds = [];
  for (const r of rows) {
    try {
      const c = JSON.parse(decryptSecret(r.enc));
      const key = `${c.username}\0${c.password}`;
      if (!c.username || !c.password || seen.has(key)) continue;
      seen.add(key); creds.push(c);
      if (creds.length >= SAMPLE) break;
    } catch { /* credencial ilegível: ignora na amostra */ }
  }
  const out = { tested: 0, ok: 0, invalid: 0, unreachable: 0 };
  const results = await Promise.all(creds.map((c) => probeCredentials(to, { username: c.username, password: c.password }).catch(() => ({ ok: false, reason: "unreachable" }))));
  for (const r of results) {
    out.tested += 1;
    if (r.ok) out.ok += 1; else if (r.reason === "invalid") out.invalid += 1; else out.unreachable += 1;
  }
  return out;
}

/** Códigos da conta que usam o DNS de origem (principal ou no conjunto). */
async function codesUsing(partnerId, fromId, transaction, codeIds = null) {
  return q(`SELECT c.id, c.code, c.label, (SELECT count(*)::int FROM activations a WHERE a.partner_code_id = c.id AND ${ELIGIBLE}) AS tvs
    FROM partner_codes c
    WHERE c.partner_id = :partnerId AND c.deleted_at IS NULL ${codeIds ? "AND c.id IN (:codeIds)" : ""}
      AND (c.provider_id = :fromId OR EXISTS (SELECT 1 FROM code_server_pools sp WHERE sp.code_id = c.id AND sp.provider_id = :fromId))
    ORDER BY c.code`, { partnerId, fromId, codeIds: codeIds || [] }, transaction);
}

/** Para "Escolher TVs": quais TVs podem ir para o destino sem mudar o código delas. */
async function splitByCode(partnerId, toId, rows) {
  const codeIds = [...new Set(rows.map((r) => r.codeId).filter(Boolean))];
  const allowed = new Map();
  if (codeIds.length) {
    const codes = await PartnerCode.findAll({ where: { id: codeIds, partnerId }, raw: true });
    for (const c of codes) {
      const servers = await serversForCode(c, { bypassCache: true }).catch(() => []);
      allowed.set(c.id, { code: c.code, ok: servers.some((s) => s.id === toId) });
    }
  }
  const movable = [], blocked = [];
  for (const r of rows) {
    if (!r.codeId || allowed.get(r.codeId)?.ok) movable.push(r);
    else blocked.push({ ...r, code: allowed.get(r.codeId)?.code || null });
  }
  return { movable, blocked };
}

/** Lista as TVs do DNS de origem para escolher (MAC, cliente, código, online). */
export async function migrationTvs(partnerId, fromId, { q: term = "", page = 1, pageSize = 50 } = {}) {
  await pair(partnerId, fromId);
  const like = term ? `%${String(term).replace(/[%_\\]/g, "")}%` : null;
  const where = `${ELIGIBLE} ${like ? "AND (a.mac ILIKE :like OR rc.name ILIKE :like OR c.code ILIKE :like)" : ""}`;
  const from = `FROM activations a
    LEFT JOIN devices d ON d.id = a.device_id
    LEFT JOIN partner_codes c ON c.id = a.partner_code_id
    LEFT JOIN reseller_clients rc ON rc.partner_id = a.partner_id AND upper(trim(rc.mac)) = upper(trim(a.mac))`;
  const [rows, [{ total }]] = await Promise.all([
    q(`SELECT a.id, trim(a.mac) AS mac, rc.name AS "clientName", c.code, d.last_seen_at AS "lastSeenAt" ${from} WHERE ${where}
       ORDER BY d.last_seen_at DESC NULLS LAST, a.activated_at DESC LIMIT :limit OFFSET :offset`,
    { partnerId, fromId, like, limit: pageSize, offset: (page - 1) * pageSize }),
    q(`SELECT count(*)::int AS total ${from} WHERE ${where}`, { partnerId, fromId, like }),
  ]);
  return { data: rows, meta: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) } };
}

/** Prévia: quantas TVs e códigos, saúde do destino e teste de contas no destino. Não altera nada. */
export async function previewMigration(partnerId, fromId, { toId, activationIds = null, codeIds = null }) {
  const { from, to } = await pair(partnerId, fromId, toId);
  const [[{ tvs }], codes, health, credentials] = await Promise.all([
    q(`SELECT count(*)::int AS tvs FROM activations a WHERE ${ELIGIBLE}`, { partnerId, fromId }),
    codesUsing(partnerId, fromId),
    healthOf(to.id),
    sampleCredentials(partnerId, fromId, to, activationIds, codeIds),
  ]);
  let selected = null;
  if (activationIds) {
    const rows = await q(`SELECT a.id, trim(a.mac) AS mac, a.partner_code_id AS "codeId" FROM activations a WHERE ${ELIGIBLE} AND a.id IN (:ids)`,
      { partnerId, fromId, ids: activationIds });
    const { movable, blocked } = await splitByCode(partnerId, to.id, rows);
    selected = { requested: activationIds.length, movable: movable.length,
      blocked: blocked.map((b) => ({ id: b.id, mac: b.mac, code: b.code, codeId: b.codeId })).slice(0, 50), blockedTotal: blocked.length };
  }
  if (codeIds) {
    const chosen = codes.filter((c) => codeIds.includes(c.id));
    selected = { codes: chosen.length, tvs: chosen.reduce((n, c) => n + c.tvs, 0) };
  }
  return { from: { id: from.id, name: from.name }, to: { id: to.id, name: to.name, baseUrl: to.baseUrl }, tvs, codes: codes.length,
    codeList: codes.slice(0, 30), targetHealth: health, credentials, selected };
}

/**
 * Executa a migração. mode "all": códigos + TVs. mode "selected": só as TVs escolhidas que o código permite.
 * Bloqueia quando o destino está fora do ar ou quando NENHUMA conta da amostra funcionou nele (force ignora o teste de contas).
 */
export async function migrateTvs(partnerId, fromId, { toId, activationIds = null, codeIds = null, force = false, notify = true }, actor) {
  const { from, to } = await pair(partnerId, fromId, toId);
  const health = await healthOf(to.id);
  if (health.state === "down") throw new AppError(409, "DNS_MARKED_DOWN", "O DNS de destino está fora do ar agora. Escolha outro ou aguarde ele voltar.");
  const cred = await sampleCredentials(partnerId, fromId, to, activationIds, codeIds);
  if (!force && cred.tested > 0 && cred.ok === 0) {
    throw new AppError(409, cred.invalid ? "DNS_CREDENTIALS_REJECTED" : "DNS_UNREACHABLE",
      cred.invalid
        ? `Nenhuma das ${cred.tested} contas testadas funcionou em “${to.name}”. As TVs ficariam sem sinal: confira se o destino é do mesmo painel.`
        : `Não foi possível testar as contas em “${to.name}” (sem resposta). Tente de novo em instantes.`,
      { credentials: cred });
  }

  let skipped = [];
  const result = await sequelize.transaction(async (t) => {
    let codesMoved = 0, ids;
    if (!activationIds) {
      // 1) Códigos: principal e conjunto passam do origem para o destino (sem duplicar quem já tinha o destino).
      const codes = await codesUsing(partnerId, from.id, t, codeIds);
      if (codeIds && !codes.length) throw new AppError(422, "NO_CODES", "Nenhum dos códigos escolhidos usa este DNS.");
      if (codes.length) {
        const codeIds = codes.map((c) => c.id);
        await sequelize.query(`DELETE FROM code_server_pools WHERE provider_id = :fromId AND code_id IN (:codeIds)
          AND code_id IN (SELECT code_id FROM code_server_pools WHERE provider_id = :toId)`, { replacements: { fromId: from.id, toId: to.id, codeIds }, transaction: t });
        await sequelize.query(`UPDATE code_server_pools SET provider_id = :toId, updated_at = now() WHERE provider_id = :fromId AND code_id IN (:codeIds)`,
          { replacements: { fromId: from.id, toId: to.id, codeIds }, transaction: t });
        await sequelize.query(`UPDATE partner_codes SET provider_id = :toId, updated_at = now() WHERE partner_id = :partnerId AND provider_id = :fromId AND id IN (:codeIds)`,
          { replacements: { fromId: from.id, toId: to.id, partnerId, codeIds }, transaction: t });
        codesMoved = codes.length;
      }
      // Tudo: todas as TVs do DNS. Por código: só as TVs desses códigos.
      ids = (await q(`SELECT a.id FROM activations a WHERE ${ELIGIBLE} ${codeIds ? "AND a.partner_code_id IN (:codeIds)" : ""} FOR UPDATE`,
        { partnerId, fromId: from.id, codeIds: codes.map((c) => c.id) }, t)).map((r) => r.id);
    } else {
      const rows = await q(`SELECT a.id, trim(a.mac) AS mac, a.partner_code_id AS "codeId" FROM activations a WHERE ${ELIGIBLE} AND a.id IN (:ids) FOR UPDATE OF a`,
        { partnerId, fromId: from.id, ids: activationIds }, t);
      const { movable, blocked } = await splitByCode(partnerId, to.id, rows);
      ids = movable.map((r) => r.id);
      skipped = blocked;
    }
    if (ids.length) {
      await sequelize.query(`UPDATE activations SET provider_id = :toId, updated_at = now() WHERE id IN (:ids)`, { replacements: { toId: to.id, ids }, transaction: t });
      // Rota fixada e preferência temporária no DNS antigo deixam de valer: a TV escolhe de novo.
      await sequelize.query(`DELETE FROM device_provider_routes WHERE activation_id IN (:ids)`, { replacements: { ids }, transaction: t });
      await sequelize.query(`DELETE FROM device_dns_overrides WHERE activation_id IN (:ids) AND provider_id = :fromId`, { replacements: { ids, fromId: from.id }, transaction: t });
    }
    if (!activationIds && !codeIds) {
      await sequelize.query(`DELETE FROM white_label_provider_routes WHERE provider_id = :fromId`, { replacements: { fromId: from.id }, transaction: t });
    }
    await audit({ actor, action: "dns.migrate", entityType: "partner_provider", entityId: from.id, transaction: t,
      metadata: { from: from.name, fromId: from.id, to: to.name, toId: to.id, mode: activationIds ? "selected" : codeIds ? "codes" : "all",
        tvs: ids.length, codes: codesMoved, skipped: skipped.length, forced: !!force, credentials: cred } });
    return { moved: ids.length, codes: codesMoved, blocked: skipped };
  });

  invalidateServerPools();
  clearResolutionCache();
  try { clearXtreamCache(); } catch { /* cache só em memória */ }
  // notify=false: quem chamou avisa só a TV migrada (ver tv-access.service), sem acordar as outras TVs da revenda
  if (notify && (result.moved || result.codes)) {
    try {
      const { broadcastDeviceHint } = await import("../../realtime/device-channel.js");
      broadcastDeviceHint({ topic: "dns-changed", partnerId });
    } catch (e) { console.warn("[dns-migrate] aviso às TVs:", e.message); }
  }
  return { from: from.name, to: to.name, moved: result.moved, codes: result.codes,
    skipped: result.blocked.length, skippedList: result.blocked.slice(0, 50).map((b) => ({ mac: b.mac, code: b.code })), credentials: cred };
}
