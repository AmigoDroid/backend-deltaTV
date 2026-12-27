/*
 * Liga o Revenda Pro ao Sigma aberto no navegador do administrador (programa em sigma-local/). O programa é quem chama o servidor, de
 * poucos em poucos segundos: conta como está e pergunta se há algo a fazer. O servidor nunca entra no computador nem no Sigma.
 *
 *   ligar: a tela gera um código de uso único (10 min) → o programa troca por uma chave própria, da qual só guardamos o hash;
 *   pedir: a tela cria a operação com um id dela → o mesmo id é sempre a mesma operação; só uma aberta de cada tipo por vez;
 *   terminar: só "done" quando o programa leu a resposta do painel. Programa que some no meio vira "failed", nunca sucesso.
 *
 * A lista de clientes lida fica só na memória deste processo por 15 minutos. No banco ficam os números e quem pediu.
 */
import { randomInt } from "node:crypto";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { audit } from "../../shared/audit.js";
import { randomToken, sha256 } from "../../shared/crypto.js";
import { AppError } from "../../shared/errors.js";
import { featureOn } from "../features/features.service.js";

export const FEATURE = "sigma-navegador";
export const KINDS = ["clientes"];
export const STATES = ["abrindo", "login", "conectado", "parado"];
const PAIR_MIN = 10; const ALIVE_S = 25; const QUEUE_S = 120; const RUN_S = 240; const KEEP_MS = 15 * 60_000;
const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // sem 0/O, 1/I/L
const q = (sql, replacements = {}, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
const results = new Map(); // id da operação → { at, data }
function keep(id, data) { for (const [k, v] of results) if (v.at < Date.now() - KEEP_MS) results.delete(k); results.set(id, { at: Date.now(), data }); }
const kept = (id) => { const r = results.get(id); return r && r.at > Date.now() - KEEP_MS ? r.data : null; };
const gone = () => new AppError(401, "SIGMA_BROWSER_OFF", "Este computador foi desligado do Revenda Pro. Gere um código novo em Painéis → Sigma no navegador.");

const OP = `id, kind, status, reason, summary, actor_name AS "by", created_at AS "createdAt", finished_at AS "finishedAt"`;
const current = async (partnerId, transaction) => (await q(`SELECT id, origin, computer, state, state_text AS "stateText", last_seen_at AS "lastSeenAt", paired_at AS "pairedAt",
  COALESCE(last_seen_at > now() - make_interval(secs => :alive), false) AS alive FROM sigma_browsers WHERE partner_id=:partnerId AND revoked_at IS NULL AND token_hash IS NOT NULL ORDER BY paired_at DESC LIMIT 1`, { partnerId, alive: ALIVE_S }, transaction))[0] || null;

/** Pedido que ninguém pegou, ou programa que sumiu no meio: termina como falha, com o motivo. */
async function closeLost(partnerId) {
  await q(`UPDATE sigma_operations o SET status='failed', finished_at=now(), reason=CASE WHEN o.status='queued' THEN 'O programa do Sigma não pegou o pedido a tempo.' ELSE 'O programa do Sigma parou antes de responder.' END
    FROM sigma_browsers b WHERE b.id=o.browser_id AND o.partner_id=:partnerId AND ((o.status='queued' AND o.created_at < now() - make_interval(secs => :queue))
      OR (o.status='running' AND (o.started_at < now() - make_interval(secs => :run) OR b.last_seen_at < now() - make_interval(secs => 60) OR b.revoked_at IS NOT NULL))) RETURNING o.id`, { partnerId, queue: QUEUE_S, run: RUN_S });
}

/* ---------- tela ---------- */
export async function overview(partnerId) {
  await closeLost(partnerId);
  const b = await current(partnerId);
  const operations = await q(`SELECT ${OP} FROM sigma_operations WHERE partner_id=:partnerId ORDER BY created_at DESC LIMIT 30`, { partnerId });
  return { browser: b && { host: new URL(b.origin).host, computer: b.computer, state: b.alive ? b.state : "desligado", text: b.alive ? b.stateText : null, lastSeenAt: b.lastSeenAt, pairedAt: b.pairedAt },
    operations: operations.map((o) => ({ ...o, hasResult: !!kept(o.id) })) };
}
export async function startPairing(partnerId, actor) {
  const code = Array.from({ length: 10 }, () => LETTERS[randomInt(LETTERS.length)]).join("");
  await q(`DELETE FROM sigma_browsers WHERE partner_id=:partnerId AND token_hash IS NULL RETURNING id`, { partnerId }); // códigos que ninguém usou
  const [row] = await q(`INSERT INTO sigma_browsers (partner_id, pair_hash, pair_expires_at, created_by) VALUES (:partnerId, :hash, now() + make_interval(mins => :min), :by) RETURNING pair_expires_at AS "expiresAt"`,
    { partnerId, hash: sha256(code), min: PAIR_MIN, by: actor?.id ? String(actor.id) : null });
  return { code, expiresAt: row.expiresAt };
}
export async function disconnect(partnerId, actor) {
  const rows = await q(`UPDATE sigma_browsers SET revoked_at=now(), pair_hash=NULL WHERE partner_id=:partnerId AND revoked_at IS NULL RETURNING id`, { partnerId });
  await closeLost(partnerId);
  if (rows.length) await audit({ actor, action: "sigma_browser.disconnect", entityType: "partner", entityId: partnerId, metadata: { browsers: rows.length } });
  return { ok: true };
}
export async function requestOperation(partnerId, { id, kind }, actor) {
  await closeLost(partnerId);
  const again = async () => (await q(`SELECT ${OP}, partner_id AS "partnerId" FROM sigma_operations WHERE id=:id`, { id }))[0];
  const same = await again();
  if (same) { if (same.partnerId !== partnerId || same.kind !== kind) throw new AppError(409, "SIGMA_BAD_ID", "Este pedido já foi usado. Tente de novo."); const { partnerId: _p, ...op } = same; return op; }
  const b = await current(partnerId);
  if (!b?.alive) throw new AppError(409, "SIGMA_BROWSER_OFFLINE", "O programa do Sigma não está aberto no computador. Abra e tente de novo.");
  if (b.state !== "conectado") throw new AppError(409, "SIGMA_BROWSER_LOGIN", b.stateText || "O Sigma ainda não está conectado. Faça o login na janela dele.");
  const [made] = await q(`INSERT INTO sigma_operations (id, partner_id, browser_id, kind, actor_id, actor_name) VALUES (:id, :partnerId, :browserId, :kind, :actorId, :actorName) ON CONFLICT DO NOTHING RETURNING ${OP}`,
    { id, partnerId, browserId: b.id, kind, actorId: actor?.id ? String(actor.id) : null, actorName: String(actor?.name || "").slice(0, 160) || null });
  if (!made) { // clique duplo com o mesmo id, ou outra consulta igual já aberta: acompanha a que existe
    const [open] = await q(`SELECT ${OP} FROM sigma_operations WHERE partner_id=:partnerId AND (id=:id OR (browser_id=:browserId AND kind=:kind AND status IN ('queued','running'))) LIMIT 1`, { id, partnerId, browserId: b.id, kind });
    if (open) return open;
    throw new AppError(409, "SIGMA_BUSY", "Outro pedido acabou de terminar. Tente de novo.");
  }
  await audit({ actor, action: `sigma_browser.${kind}`, entityType: "sigma_operation", entityId: id, metadata: { host: new URL(b.origin).host } });
  return made;
}
export async function operation(partnerId, id) {
  await closeLost(partnerId);
  const [op] = await q(`SELECT ${OP} FROM sigma_operations WHERE id=:id AND partner_id=:partnerId`, { id, partnerId });
  if (!op) throw new AppError(404, "NOT_FOUND", "Pedido não encontrado.");
  return { ...op, result: kept(id) };
}

/* ---------- programa ---------- */
export async function pair({ code, origin, computer }) {
  const token = randomToken();
  const partnerId = await sequelize.transaction(async (t) => {
    const [row] = await q(`SELECT id, partner_id AS "partnerId", created_by AS "createdBy" FROM sigma_browsers WHERE pair_hash=:hash AND pair_expires_at > now() AND revoked_at IS NULL FOR UPDATE`, { hash: sha256(code.toUpperCase()) }, t);
    if (!row || !(await featureOn(FEATURE, row.partnerId))) throw new AppError(404, "SIGMA_BAD_CODE", "Código inválido ou vencido. Gere outro no Revenda Pro.");
    await q(`UPDATE sigma_browsers SET revoked_at=now() WHERE partner_id=:partnerId AND id<>:id AND revoked_at IS NULL RETURNING id`, row, t); // um computador por conta: o novo substitui
    await q(`UPDATE sigma_browsers SET token_hash=:token, pair_hash=NULL, pair_expires_at=NULL, origin=:origin, computer=:computer, state='abrindo', paired_at=now(), last_seen_at=now() WHERE id=:id RETURNING id`, { ...row, token: sha256(token), origin, computer }, t);
    await audit({ actor: { type: "partner", id: row.createdBy, partnerId: row.partnerId }, action: "sigma_browser.connect", entityType: "sigma_browser", entityId: row.id, metadata: { host: new URL(origin).host, computer }, transaction: t });
    return row.partnerId;
  });
  await closeLost(partnerId);
  return { token };
}
export async function browserOf(token) {
  const [b] = token ? await q(`SELECT id, partner_id AS "partnerId", origin FROM sigma_browsers WHERE token_hash=:hash AND revoked_at IS NULL`, { hash: sha256(token) }) : [];
  if (!b || !(await featureOn(FEATURE, b.partnerId))) throw gone();
  return b;
}
const parts = new Map(); // id da operação → { at, list: [pedaço 0, pedaço 1...] }
/** A lista vem em pedaços: o servidor só aceita pedidos pequenos. O mesmo pedaço repetido só substitui. */
export async function part(b, id, { n, clients }) {
  const [op] = await q(`SELECT id FROM sigma_operations WHERE id=:id AND browser_id=:browserId AND status='running'`, { id, browserId: b.id });
  if (!op) throw new AppError(409, "SIGMA_CLOSED", "Este pedido já foi encerrado.");
  for (const [k, v] of parts) if (v.at < Date.now() - KEEP_MS) parts.delete(k);
  const p = parts.get(id) || { list: [] }; p.at = Date.now(); p.list[n] = clients; parts.set(id, p); return { ok: true };
}
/** Sinal de vida. Com o Sigma conectado, entrega no máximo uma operação, e nunca duas ao mesmo tempo. */
export async function beat(b, { state, text }) {
  await q(`UPDATE sigma_browsers SET state=:state, state_text=:text, last_seen_at=now() WHERE id=:id RETURNING id`, { id: b.id, state, text: text || null });
  if (state !== "conectado") return { operation: null };
  await closeLost(b.partnerId);
  const [op] = await q(`UPDATE sigma_operations SET status='running', started_at=now() WHERE id=(SELECT id FROM sigma_operations WHERE browser_id=:id AND status='queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
    AND NOT EXISTS (SELECT 1 FROM sigma_operations WHERE browser_id=:id AND status='running') RETURNING id, kind`, { id: b.id });
  return { operation: op || null };
}
export async function finish(b, id, { ok, reason, total, parts: count = 0 }) {
  const got = parts.get(id)?.list || []; parts.delete(id); const clients = Array.from({ length: count }, (_, i) => got[i]);
  if (ok && clients.some((x) => !x)) { ok = false; reason = "A lista chegou incompleta ao Revenda Pro. Consulte de novo."; }
  const summary = ok ? { read: clients.flat().length, total: total ?? null } : {};
  const [op] = await q(`UPDATE sigma_operations SET status=:status, reason=:reason, summary=CAST(:summary AS jsonb), finished_at=now() WHERE id=:id AND browser_id=:browserId AND status='running' RETURNING id`,
    { id, browserId: b.id, status: ok ? "done" : "failed", reason: ok ? null : reason || "O programa não informou o motivo.", summary: JSON.stringify(summary) });
  if (!op) return { ok: true, ignored: true }; // resposta repetida, ou que chegou depois de o pedido já ter sido encerrado
  if (ok) keep(id, { clients: clients.flat(), total: total ?? null, readAt: new Date().toISOString() });
  return { ok: true };
}
