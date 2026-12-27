/*
 * Liga o Revenda Pro ao Sigma aberto no navegador do administrador (programa em sigma-local/). O programa é quem chama o servidor, de
 * poucos em poucos segundos: conta como está e pergunta se há algo a fazer. O servidor nunca entra no computador nem no Sigma.
 *
 *   ligar: a tela gera um código de uso único (10 min) → o programa troca por uma chave própria, da qual só guardamos o hash;
 *   pedir: a tela cria a operação com um id dela → o mesmo id é sempre a mesma operação; só uma aberta de cada tipo por vez;
 *   terminar: só "done" quando o programa conferiu no painel. Consulta que se perde vira "failed"; alteração que se perde vira "unsure"
 *   (pode ter acontecido) e nunca é repetida sozinha. Renovar o mesmo cliente de novo em seguida exige uma segunda confirmação.
 *
 * A lista de clientes lida fica só na memória deste processo por 15 minutos. No banco ficam os números e quem pediu; nas alterações, também o
 * usuário do cliente e o vencimento. A senha de um acesso criado só passa pela memória, e nome, telefone e observação ficam no pedido só
 * até ele terminar.
 */
import { randomInt } from "node:crypto";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { audit } from "../../shared/audit.js";
import { decryptSecret, encryptSecret, randomToken, sha256 } from "../../shared/crypto.js";
import { AppError } from "../../shared/errors.js";
import { featureOn } from "../features/features.service.js";

export const FEATURE = "sigma-navegador";
/** Quem tem painéis Sigma cadastrados (integracao-sigma) também usa o navegador: é por ele que o painel funciona sem PC executor. */
export const allowed = async (partnerId) => (await featureOn(FEATURE, partnerId)) || featureOn("integracao-sigma", partnerId);
/** changes: mexe no Sigma. */
const KIND = { clientes: {}, testes: {}, pacotes: {}, renovar: { changes: true }, teste: { changes: true }, criar: { changes: true }, editar: { changes: true }, bloquear: { changes: true }, apagar: { changes: true } };
const CHANGES = Object.keys(KIND).filter((k) => KIND[k].changes);
const AGAIN_MIN = 30;
export const STATES = ["abrindo", "login", "conectado", "parado"];
const PAIR_MIN = 10; const ALIVE_S = 25; const QUEUE_S = 120; const RUN_S = 360; const KEEP_MS = 15 * 60_000;
const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // sem 0/O, 1/I/L
const q = (sql, replacements = {}, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
const results = new Map(); // id da operação → { at, data }
function keep(id, data, partnerId) { for (const [k, v] of results) if (v.at < Date.now() - KEEP_MS) results.delete(k); results.set(id, { at: Date.now(), data, partnerId }); }
/** Depois de uma mudança conferida, a lista já lida acompanha, sem consultar o Sigma inteiro de novo. */
function follow(partnerId, op, created) {
  const p = op.params || {}; const each = (fn) => (c) => (c.username === op.target ? fn(c) : c);
  for (const { data, partnerId: owner } of results.values()) {
    if (owner !== partnerId || !data.clients) continue;
    if (op.kind === "apagar") data.clients = data.clients.filter((c) => c.username !== op.target);
    if (op.kind === "bloquear") data.clients = data.clients.map(each((c) => ({ ...c, status: p.on ? "INACTIVE" : "ACTIVE" })));
    if (op.kind === "editar" && p.patch?.name !== undefined) data.clients = data.clients.map(each((c) => ({ ...c, name: p.patch.name })));
    if (op.kind === "criar") data.clients = [...data.clients.filter((c) => c.username !== op.target), { username: created.username, name: p.name || "", until: created.until, status: "ACTIVE", trial: false, package: created.package, server: created.server, screens: created.screens }];
  }
}
const kept = (id) => { const r = results.get(id); return r && r.at > Date.now() - KEEP_MS ? r.data : null; };
const gone = () => new AppError(401, "SIGMA_BROWSER_OFF", "Este computador foi desligado do Revenda Pro. Gere um código novo em Painéis → Sigma no navegador.");

const OP = `id, kind, target, status, reason, summary, actor_name AS "by", created_at AS "createdAt", finished_at AS "finishedAt"`;
const current = async (partnerId, transaction) => (await q(`SELECT id, origin, computer, state, state_text AS "stateText", last_seen_at AS "lastSeenAt", paired_at AS "pairedAt",
  COALESCE(last_seen_at > now() - make_interval(secs => :alive), false) AS alive FROM sigma_browsers WHERE partner_id=:partnerId AND revoked_at IS NULL AND token_hash IS NOT NULL ORDER BY paired_at DESC LIMIT 1`, { partnerId, alive: ALIVE_S }, transaction))[0] || null;

/** Pedido que ninguém pegou, ou programa que sumiu no meio: termina como falha, com o motivo. */
async function closeLost(partnerId) {
  await q(`UPDATE sigma_operations o SET status=CASE WHEN o.status='running' AND o.kind IN (:changes) THEN 'unsure' ELSE 'failed' END, finished_at=now(), params='{}', reason=CASE WHEN o.status='queued' THEN 'O programa do Sigma não pegou o pedido a tempo. Nada foi feito.'
      WHEN o.kind IN (:changes) THEN 'O programa do Sigma parou antes de confirmar. Confira no Sigma antes de tentar de novo.' ELSE 'O programa do Sigma parou antes de responder.' END
    FROM sigma_browsers b WHERE b.id=o.browser_id AND o.partner_id=:partnerId AND ((o.status='queued' AND o.created_at < now() - make_interval(secs => :queue))
      OR (o.status='running' AND (o.started_at < now() - make_interval(secs => :run) OR b.last_seen_at < now() - make_interval(secs => 60) OR b.revoked_at IS NOT NULL))) RETURNING o.id`, { partnerId, queue: QUEUE_S, run: RUN_S, changes: CHANGES });
}

/* ---------- acesso salvo ---------- */
// A VPS não entra no Sigma: guarda o acesso cifrado e devolve a senha só para a tela da própria conta, que faz o login pelo navegador.
async function accessOf(partnerId) { const [r] = await q(`SELECT enc FROM sigma_accesses WHERE partner_id=:partnerId`, { partnerId }); try { return r ? JSON.parse(decryptSecret(r.enc)) : null; } catch { return null; } }
const trail = (partnerId, actor, action, origin) => audit({ actor, action: `sigma_access.${action}`, entityType: "partner", entityId: partnerId, metadata: origin ? { host: new URL(origin).host } : {} });
export async function saveAccess(partnerId, { origin, username, password }, actor) {
  await q(`INSERT INTO sigma_accesses (partner_id, enc, saved_by) VALUES (:partnerId, :enc, :by) ON CONFLICT (partner_id) DO UPDATE SET enc=EXCLUDED.enc, saved_by=EXCLUDED.saved_by, updated_at=now() RETURNING partner_id`,
    { partnerId, enc: encryptSecret(JSON.stringify({ origin, username, password })), by: actor?.id ? String(actor.id) : null });
  await trail(partnerId, actor, "save", origin); return { ok: true };
}
/** Só para o mesmo endereço e usuário que foram salvos: a senha nunca sai para outro painel. */
export async function useAccess(partnerId, { origin, username }, actor) {
  const a = await accessOf(partnerId);
  if (!a || a.origin !== origin || a.username !== username) throw new AppError(404, "SIGMA_NO_ACCESS", "Não há senha salva para este endereço e usuário. Digite a senha.");
  await trail(partnerId, actor, "use", origin); return { password: a.password };
}
export async function forgetAccess(partnerId, actor) {
  const rows = await q(`DELETE FROM sigma_accesses WHERE partner_id=:partnerId RETURNING partner_id`, { partnerId });
  if (rows.length) await trail(partnerId, actor, "forget"); return { ok: true };
}

/* ---------- tela ---------- */
export async function overview(partnerId) {
  await closeLost(partnerId);
  const b = await current(partnerId);
  const operations = await q(`SELECT ${OP} FROM sigma_operations WHERE partner_id=:partnerId ORDER BY created_at DESC LIMIT 30`, { partnerId });
  const access = await accessOf(partnerId).catch(() => null); // sem a tabela ainda (migração pendente), a tela segue sem o acesso salvo
  return { saved: access && { origin: access.origin, username: access.username }, browser: b && { host: new URL(b.origin).host, computer: b.computer, state: b.alive ? b.state : "desligado", text: b.alive ? b.stateText : null, lastSeenAt: b.lastSeenAt, pairedAt: b.pairedAt },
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
export async function requestOperation(partnerId, { id, kind, username = null, packageId = null, label = null, again = false, data = null }, actor) {
  const target = username || label; const params = { ...(username ? { username } : {}), ...(packageId ? { packageId } : {}), ...(data || {}) };
  await closeLost(partnerId);
  const existing = async () => (await q(`SELECT ${OP}, partner_id AS "partnerId" FROM sigma_operations WHERE id=:id`, { id }))[0];
  const same = await existing();
  if (same) { if (same.partnerId !== partnerId || same.kind !== kind || (target || null) !== same.target) throw new AppError(409, "SIGMA_BAD_ID", "Este pedido já foi usado. Tente de novo."); const { partnerId: _p, ...op } = same; return op; }
  const b = await current(partnerId);
  if (!b?.alive) throw new AppError(409, "SIGMA_BROWSER_OFFLINE", "O programa do Sigma não está aberto no computador. Abra e tente de novo.");
  if (b.state !== "conectado") throw new AppError(409, "SIGMA_BROWSER_LOGIN", b.stateText || "O Sigma ainda não está conectado. Faça o login na janela dele.");
  if (kind === "renovar" && !again) {
    const [last] = await q(`SELECT status FROM sigma_operations WHERE partner_id=:partnerId AND kind='renovar' AND target=:target AND ((status='done' AND created_at > now() - make_interval(mins => :min)) OR (status='unsure' AND created_at > now() - interval '24 hours')) ORDER BY created_at DESC LIMIT 1`, { partnerId, target, min: AGAIN_MIN });
    if (last) throw new AppError(409, "SIGMA_RENEW_AGAIN", last.status === "unsure" ? "A última renovação deste cliente não foi confirmada. Confira no Sigma se ela aconteceu." : "Este cliente acabou de ser renovado por aqui.");
  }
  const [made] = await q(`INSERT INTO sigma_operations (id, partner_id, browser_id, kind, target, params, actor_id, actor_name) VALUES (:id, :partnerId, :browserId, :kind, :target, CAST(:params AS jsonb), :actorId, :actorName) ON CONFLICT DO NOTHING RETURNING ${OP}`,
    { id, partnerId, browserId: b.id, kind, target, params: JSON.stringify(params), actorId: actor?.id ? String(actor.id) : null, actorName: String(actor?.name || "").slice(0, 160) || null });
  if (!made) { // clique duplo com o mesmo id, ou outra consulta igual já aberta: acompanha a que existe
    const [open] = await q(`SELECT ${OP} FROM sigma_operations WHERE partner_id=:partnerId AND (id=:id OR (browser_id=:browserId AND kind=:kind AND status IN ('queued','running'))) LIMIT 1`, { id, partnerId, browserId: b.id, kind });
    if (open && (open.id === id || (open.target === (target || null) && !KIND[kind].changes))) return open;
    if (open) throw new AppError(409, "SIGMA_BUSY", "Já há um pedido deste tipo em andamento. Espere ele terminar."); // alteração: nunca confunde um cliente com outro
    throw new AppError(409, "SIGMA_BUSY", "Outro pedido acabou de terminar. Tente de novo.");
  }
  await audit({ actor, action: `sigma_browser.${kind}`, entityType: "sigma_operation", entityId: id, metadata: { host: new URL(b.origin).host, ...(target ? { target } : {}) } });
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
    if (!row || !(await allowed(row.partnerId))) throw new AppError(404, "SIGMA_BAD_CODE", "Código inválido ou vencido. Gere outro no Revenda Pro.");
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
  if (!b || !(await allowed(b.partnerId))) throw gone();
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
    AND NOT EXISTS (SELECT 1 FROM sigma_operations WHERE browser_id=:id AND status='running') RETURNING id, kind, params`, { id: b.id });
  return { operation: op || null };
}
/** Confere o resultado com o que foi pedido e devolve { status, reason, summary, data }. */
function outcome(op, { ok, reason, unsure, total, parts: count, tests, packages, renewed, trial, created, changed }, got) {
  const lost = (why) => ({ status: KIND[op.kind].changes ? "unsure" : "failed", reason: why, summary: {} });
  if (!ok) return { status: unsure && KIND[op.kind].changes ? "unsure" : "failed", reason: reason || "O programa não informou o motivo.", summary: {} };
  if (op.kind === "clientes" && count != null) {
    const list = Array.from({ length: count }, (_, i) => got[i]); if (list.some((x) => !x)) return lost("A lista chegou incompleta ao Revenda Pro. Consulte de novo.");
    const clients = list.flat(); return { status: "done", summary: { read: clients.length, total: total ?? null }, data: { clients, total: total ?? null } };
  }
  if (op.kind === "testes" && tests) return { status: "done", summary: { read: tests.length }, data: { tests } };
  if (op.kind === "pacotes" && packages) return { status: "done", summary: { read: packages.length }, data: { packages } };
  if (op.kind === "renovar" && renewed?.username === op.target && renewed.until > renewed.before) return { status: "done", summary: { before: renewed.before, until: renewed.until }, data: { renewed } };
  if (op.kind === "teste" && trial) return { status: "done", summary: { username: trial.username, until: trial.until }, data: { trial } };
  if (op.kind === "criar" && created?.username === op.target) return { status: "done", summary: { username: created.username, until: created.until }, data: { created } };
  if (["editar", "bloquear", "apagar"].includes(op.kind) && changed?.username === op.target) return { status: "done", summary: op.kind === "bloquear" ? { on: !!op.params?.on } : {}, data: null };
  return lost("O programa mandou um resultado que não combina com o pedido. Confira no Sigma.");
}
export async function finish(b, id, body) {
  const got = parts.get(id)?.list || []; parts.delete(id);
  const [op] = await q(`SELECT kind, target, params, actor_id AS "actorId", actor_name AS "actorName" FROM sigma_operations WHERE id=:id AND browser_id=:browserId`, { id, browserId: b.id });
  if (!op) return { ok: true, ignored: true };
  const r = outcome(op, body, got);
  // "unsure" ainda aceita a resposta: o programa pode ter voltado depois de uma queda, com a conferência feita.
  const [saved] = await q(`UPDATE sigma_operations SET status=:status, reason=:reason, summary=CAST(:summary AS jsonb), params='{}', finished_at=now() WHERE id=:id AND status IN ('running','unsure') RETURNING id`, { id, status: r.status, reason: r.reason || null, summary: JSON.stringify(r.summary) });
  if (!saved) return { ok: true, ignored: true }; // resposta repetida, ou que chegou depois de o pedido já ter sido encerrado
  if (r.data) keep(id, { ...r.data, readAt: new Date().toISOString() }, b.partnerId);
  if (r.status === "done" && KIND[op.kind].changes) follow(b.partnerId, op, r.data?.created);
  if (KIND[op.kind].changes) await audit({ actor: { type: "partner", id: op.actorId, name: op.actorName, partnerId: b.partnerId }, action: `sigma_browser.${op.kind}.result`, entityType: "sigma_operation", entityId: id, result: r.status === "done" ? "success" : "failure", metadata: { target: op.target, status: r.status, ...(r.reason ? { reason: r.reason } : {}), ...r.summary } });
  return { ok: true };
}
