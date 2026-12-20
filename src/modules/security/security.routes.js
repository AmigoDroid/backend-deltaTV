// Painel admin → Segurança (exclusivo do Superadmin): bloqueios, desbloqueio, bloqueio manual e IPs de confiança.
import { Router } from "express";
import { QueryTypes } from "sequelize";
import { z } from "zod";
import { sequelize } from "../../db/sequelize.js";
import { AppError } from "../../shared/errors.js";
import { audit, actorOf } from "../../shared/audit.js";
import { forgetTarget, isPrivateIp, normalizeIp, parseTarget, reloadShield, shieldSnapshot } from "./shield.js";
import net from "node:net";

export const securityRoutes = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
securityRoutes.use((req, _res, next) => {
  if (req.user?.role !== "superadmin") throw new AppError(403, "FORBIDDEN", "Exclusivo do superadmin.");
  next();
});
securityRoutes.param("id", (_req, _res, next, id) => (UUID.test(id) ? next() : next(new AppError(404, "NOT_FOUND", "Registro não encontrado."))));

const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const BLOCK_COLS = `id, ip, reason, details, source, hits, expires_at AS "expiresAt", unblocked_at AS "unblockedAt",
  unblocked_by AS "unblockedBy", created_by AS "createdBy", created_at AS "createdAt"`;

function covers(targetText, ip) {
  const t = parseTarget(targetText);
  if (!t || !ip) return false;
  const l = new net.BlockList();
  if (t.prefix === (t.type === "ipv6" ? 128 : 32)) l.addAddress(t.addr, t.type); else l.addSubnet(t.addr, t.prefix, t.type);
  return l.check(ip, net.isIPv6(ip) ? "ipv6" : "ipv4");
}

securityRoutes.get("/", async (req, res) => {
  const [active, history, allowlist] = await Promise.all([
    q(`SELECT ${BLOCK_COLS} FROM security_blocks WHERE unblocked_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 500`),
    q(`SELECT ${BLOCK_COLS} FROM security_blocks WHERE unblocked_at IS NOT NULL OR expires_at <= now() ORDER BY created_at DESC LIMIT 100`),
    q(`SELECT id, cidr, note, created_at AS "createdAt" FROM security_allowlist ORDER BY created_at DESC`),
  ]).catch((err) => {
    if (/security_/.test(String(err?.parent?.message || err?.message))) throw new AppError(503, "SECURITY_NOT_MIGRATED", "Rode as migrações do banco (npm run db:migrate) para ativar o escudo.");
    throw err;
  });
  res.set("Cache-Control", "no-store").json({ ...shieldSnapshot(), yourIp: normalizeIp(req.ip), active, history, allowlist });
});

const blockSchema = z.object({
  ip: z.string().trim().min(2).max(64),
  hours: z.coerce.number().min(0).max(24 * 365).default(24), // 0 = permanente
  note: z.string().trim().max(160).optional(),
});
securityRoutes.post("/blocks", async (req, res) => {
  const body = blockSchema.parse(req.body);
  const t = parseTarget(body.ip);
  if (!t) throw new AppError(400, "INVALID_IP", "IP ou faixa inválida (ex.: 203.0.113.7 ou 203.0.113.0/24).");
  if (isPrivateIp(t.addr)) throw new AppError(400, "PRIVATE_IP", "IPs locais/privados não são bloqueados.");
  const me = normalizeIp(req.ip);
  if (covers(t.text, me)) throw new AppError(400, "OWN_IP", "Esse bloqueio incluiria o seu próprio IP. Use outra rede ou outro IP.");
  const [row] = await q(
    `INSERT INTO security_blocks (ip, reason, details, source, expires_at, created_by)
     VALUES (:ip, 'manual', CAST(:details AS jsonb), 'manual', ${body.hours ? "now() + (:h || ' hours')::interval" : "'9999-12-31'::timestamptz"}, :by)
     RETURNING ${BLOCK_COLS}`,
    { ip: t.text, details: JSON.stringify({ label: "Bloqueio manual", note: body.note || null }), h: String(body.hours), by: req.user.id });
  await audit({ actor: actorOf(req), action: "security.block", entityType: "security_block", entityId: row.id, metadata: { ip: t.text, hours: body.hours, note: body.note || null } });
  await reloadShield();
  res.status(201).json({ block: row });
});

const unblockSchema = z.object({ trust: z.boolean().optional(), note: z.string().trim().max(160).optional() });
securityRoutes.post("/blocks/:id/unblock", async (req, res) => {
  const body = unblockSchema.parse(req.body ?? {});
  const [row] = await q(
    `UPDATE security_blocks SET unblocked_at = now(), unblocked_by = :by, updated_at = now()
     WHERE id = :id AND unblocked_at IS NULL RETURNING ${BLOCK_COLS}`, { id: req.params.id, by: req.user.id });
  if (!row) throw new AppError(404, "NOT_FOUND", "Bloqueio não encontrado ou já liberado.");
  if (body.trust) {
    await q(`INSERT INTO security_allowlist (cidr, note, created_by) VALUES (:cidr, :note, :by) ON CONFLICT (cidr) DO NOTHING RETURNING id`,
      { cidr: row.ip, note: body.note || "Liberado ao desbloquear", by: req.user.id });
  }
  forgetTarget(row.ip);
  await audit({ actor: actorOf(req), action: "security.unblock", entityType: "security_block", entityId: row.id, metadata: { ip: row.ip, trust: !!body.trust } });
  await reloadShield();
  res.json({ block: row });
});

securityRoutes.post("/unblock-all", async (req, res) => {
  const rows = await q(`UPDATE security_blocks SET unblocked_at = now(), unblocked_by = :by, updated_at = now()
    WHERE unblocked_at IS NULL AND expires_at > now() RETURNING ip`, { by: req.user.id });
  for (const r of rows) forgetTarget(r.ip);
  await audit({ actor: actorOf(req), action: "security.unblock_all", entityType: "security_block", entityId: null, metadata: { count: rows.length } });
  await reloadShield();
  res.json({ unblocked: rows.length });
});

const allowSchema = z.object({ cidr: z.string().trim().min(2).max(64), note: z.string().trim().max(160).optional() });
securityRoutes.post("/allowlist", async (req, res) => {
  const body = allowSchema.parse(req.body);
  const t = parseTarget(body.cidr);
  if (!t) throw new AppError(400, "INVALID_IP", "IP ou faixa inválida (ex.: 203.0.113.7 ou 203.0.113.0/24).");
  const [row] = await q(`INSERT INTO security_allowlist (cidr, note, created_by) VALUES (:cidr, :note, :by)
    ON CONFLICT (cidr) DO UPDATE SET note = EXCLUDED.note RETURNING id, cidr, note, created_at AS "createdAt"`,
  { cidr: t.text, note: body.note || null, by: req.user.id });
  // Um IP de confiança não pode continuar bloqueado.
  const freed = await q(`UPDATE security_blocks SET unblocked_at = now(), unblocked_by = :by, updated_at = now()
    WHERE unblocked_at IS NULL AND expires_at > now() AND CAST(ip AS inet) <<= CAST(:cidr AS inet) RETURNING ip`,
  { cidr: t.text, by: req.user.id });
  forgetTarget(t.text);
  await audit({ actor: actorOf(req), action: "security.allow", entityType: "security_allowlist", entityId: row.id, metadata: { cidr: t.text, freed: freed.length } });
  await reloadShield();
  res.status(201).json({ allow: row, unblocked: freed.length });
});

securityRoutes.delete("/allowlist/:id", async (req, res) => {
  const [row] = await q(`DELETE FROM security_allowlist WHERE id = :id RETURNING id, cidr`, { id: req.params.id });
  if (!row) throw new AppError(404, "NOT_FOUND", "IP de confiança não encontrado.");
  await audit({ actor: actorOf(req), action: "security.disallow", entityType: "security_allowlist", entityId: row.id, metadata: { cidr: row.cidr } });
  await reloadShield();
  res.json({ ok: true });
});

const settingsSchema = z.object({ autoBlock: z.boolean() });
securityRoutes.put("/settings", async (req, res) => {
  const { autoBlock } = settingsSchema.parse(req.body);
  await q(`INSERT INTO security_settings (key, value, updated_by, updated_at) VALUES ('auto_block', CAST(:v AS jsonb), :by, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now() RETURNING key`,
  { v: JSON.stringify(autoBlock), by: req.user.id });
  await audit({ actor: actorOf(req), action: "security.settings", entityType: "security_settings", entityId: null, metadata: { autoBlock } });
  await reloadShield();
  res.json({ autoBlock });
});
