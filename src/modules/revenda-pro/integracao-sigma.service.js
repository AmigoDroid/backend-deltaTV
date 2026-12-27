/*
 * Integração Sigma residencial. Um worker num PC de casa (repo integracao-sigma) faz o login no Sigma pela conexão residencial; a VPS
 * só orquestra: pareia o worker, guarda os painéis com a credencial cifrada, enfileira a tarefa e recebe o estado. A VPS NUNCA entra no
 * Sigma. Em paralelo ao fluxo antigo (sigma-navegador), sem tocá-lo.
 *
 *   parear: a tela gera um código de uso único → o worker troca por uma chave própria (guardamos só o hash);
 *   pedir:  a tela cria a tarefa com um id → o mesmo id é a mesma tarefa; uma ativa por worker de cada vez;
 *   entregar: no sinal de vida, a tarefa leva a credencial decifrada do painel, só para o worker pareado da conta;
 *   renovar: só quem pagou (sigma-fila.service.js). O worker nunca renova alguém por estar vencido;
 *   terminar: o worker reporta o estado real (seção 7). A senha do Sigma fica cifrada em repouso e nunca vai para log ou auditoria.
 */
import { randomInt, randomUUID } from "node:crypto";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { audit } from "../../shared/audit.js";
import { decryptSecret, encryptSecret, randomToken, sha256 } from "../../shared/crypto.js";
import { AppError } from "../../shared/errors.js";
import { featureOn } from "../features/features.service.js";
import * as fila from "./sigma-fila.service.js";

export const FEATURE = "integracao-sigma";
export const ESTADOS = ["aguardando", "em_execucao", "autenticacao_concluida", "falha_autenticacao", "verificacao_humana", "bloqueado", "erro_comunicacao", "concluido", "cancelado"];
const TERMINAIS = new Set(["autenticacao_concluida", "falha_autenticacao", "verificacao_humana", "bloqueado", "erro_comunicacao", "concluido", "cancelado"]);
export const STATES = ["online", "ocupado", "parado", "diagnostico"];
const PAIR_MIN = 10; const ALIVE_S = 25; const QUEUE_S = 120; const RUN_S = 300; const RENEW_S = 3600;
const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const q = (sql, replacements = {}, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
const gone = () => new AppError(401, "SIGMA_WORKER_OFF", "Este executor foi desligado. Pareie de novo em Painéis → Sigma Integração Residencial.");

const open = (enc) => { try { return JSON.parse(decryptSecret(enc)); } catch { return null; } };
const seal = (cfg) => encryptSecret(JSON.stringify(cfg));
const TASK = `id, panel_id AS "panelId", kind, estado, report, motivo, actor_name AS "by", created_at AS "createdAt", finished_at AS "finishedAt"`;

/** Tarefas que ninguém pegou ou que o worker abandonou: terminam como erro de comunicação. `partnerId` nulo: todas as contas. */
async function closeLost(partnerId) {
  const lost = await q(`UPDATE sigma_tasks t SET estado='erro_comunicacao', finished_at=now(),
      motivo=CASE WHEN t.estado='aguardando' THEN 'O executor não pegou a tarefa a tempo.' ELSE 'O executor parou antes de responder.' END
    FROM sigma_workers w WHERE w.id=t.worker_id AND (CAST(:partnerId AS uuid) IS NULL OR t.partner_id=CAST(:partnerId AS uuid)) AND
      ((t.estado='aguardando' AND t.created_at < now() - make_interval(secs => :queue))
        OR (t.estado='em_execucao' AND (t.started_at < now() - make_interval(secs => CASE WHEN t.kind='renovar' THEN :renew ELSE :run END) OR w.last_seen_at < now() - make_interval(secs => 60) OR w.revoked_at IS NOT NULL))) RETURNING t.id, t.kind, t.motivo`,
    { partnerId, queue: QUEUE_S, run: RUN_S, renew: RENEW_S });
  for (const t of lost) if (t.kind === "renovar") await fila.settle(t.id, { motivo: t.motivo });
}
/** A cada minuto: PC que caiu no meio não deixa pagamento esquecido. */
export async function sweepLost() { await closeLost(null); await fila.sweepOrphans(); }
const workerAtual = async (partnerId, transaction) => (await q(`SELECT id, computer, state, state_text AS "stateText", last_seen_at AS "lastSeenAt", paired_at AS "pairedAt",
  COALESCE(last_seen_at > now() - make_interval(secs => :alive), false) AS alive FROM sigma_workers WHERE partner_id=:partnerId AND revoked_at IS NULL AND token_hash IS NOT NULL ORDER BY paired_at DESC LIMIT 1`, { partnerId, alive: ALIVE_S }, transaction))[0] || null;

/* ---------- painéis (credencial cifrada) ---------- */
const PANEL_COLS = `id, name, enc, executor, status, auto_renovar AS "autoRenovar", cap, created_at AS "createdAt"`;
const panelView = (p) => { const c = open(p.enc) || {}; let host = null; try { host = c.url ? new URL(c.url).host : null; } catch { /* url ruim */ } return { id: p.id, name: p.name, status: p.status, executor: p.executor, host, username: c.username || null, autoRenovar: !!p.autoRenovar, cap: p.cap ?? 50, createdAt: p.createdAt }; };
export async function listPanels(partnerId) {
  const rows = await q(`SELECT ${PANEL_COLS} FROM sigma_panels WHERE partner_id=:partnerId ORDER BY created_at, name`, { partnerId });
  const dns = await q(`SELECT id, name, sigma_panel_id AS "panelId" FROM partner_providers WHERE partner_id=:partnerId AND sigma_panel_id IS NOT NULL AND panel_id IS NULL AND deleted_at IS NULL ORDER BY created_at`, { partnerId });
  return rows.map((p) => ({ ...panelView(p), dns: dns.filter((d) => d.panelId === p.id).map(({ id, name }) => ({ id, name })) }));
}
export async function createPanel(partnerId, { name, url, username, password, status = "ativo", executor = null, autoRenovar = false, cap = 50 }, actor) {
  const [row] = await q(`INSERT INTO sigma_panels (partner_id, name, enc, executor, status, auto_renovar, cap, created_by) VALUES (:partnerId, :name, :enc, :executor, :status, :auto, :cap, :by) RETURNING ${PANEL_COLS}`,
    { partnerId, name, enc: seal({ url, username, password }), executor, status, auto: !!autoRenovar, cap, by: actor?.id ? String(actor.id) : null });
  await audit({ actor, action: "sigma_panel.create", entityType: "sigma_panel", entityId: row.id, metadata: { name, host: new URL(url).host } });
  return panelView(row);
}
export async function updatePanel(partnerId, id, { name, url, username, password, status, executor, autoRenovar, cap }, actor) {
  const [cur] = await q(`SELECT enc FROM sigma_panels WHERE id=:id AND partner_id=:partnerId`, { id, partnerId });
  if (!cur) throw new AppError(404, "NOT_FOUND", "Painel não encontrado.");
  const old = open(cur.enc) || {}; const cfg = { url: url ?? old.url, username: username ?? old.username, password: password ?? old.password };
  const sets = ["enc=:enc", "updated_at=now()"]; const rep = { id, partnerId, enc: seal(cfg) };
  for (const [col, v] of [["name", name], ["executor", executor], ["status", status], ["auto_renovar", autoRenovar], ["cap", cap]]) if (v !== undefined) { sets.push(`${col}=:${col}`); rep[col] = v; }
  const [row] = await q(`UPDATE sigma_panels SET ${sets.join(", ")} WHERE id=:id AND partner_id=:partnerId RETURNING ${PANEL_COLS}`, rep);
  await audit({ actor, action: "sigma_panel.update", entityType: "sigma_panel", entityId: id, metadata: { host: (() => { try { return new URL(cfg.url).host; } catch { return null; } })() } });
  return panelView(row);
}
/** Liga um DNS a este painel (ou desliga). Pagamento de TV nesse DNS passa a entrar na fila deste Sigma. */
export async function linkDns(partnerId, id, { providerId, on }, actor) {
  const [p] = await q(`SELECT id FROM sigma_panels WHERE id=:id AND partner_id=:partnerId`, { id, partnerId });
  const [d] = await q(`SELECT name, panel_id AS "panelId", sigma_panel_id AS "sigmaId" FROM partner_providers WHERE id=:providerId AND partner_id=:partnerId AND deleted_at IS NULL`, { providerId, partnerId });
  if (!p || !d) throw new AppError(404, "NOT_FOUND", "Painel ou DNS não encontrado. Atualize a página.");
  if (on && (d.panelId || (d.sigmaId && d.sigmaId !== id))) throw new AppError(409, "SIGMA_DNS_USED", `O DNS “${d.name}” já é de outro painel. Tire de lá primeiro.`);
  await q(`UPDATE partner_providers SET sigma_panel_id=CASE WHEN :on THEN CAST(:id AS uuid) ELSE NULL END WHERE id=:providerId AND partner_id=:partnerId AND (:on OR sigma_panel_id=:id) RETURNING id`, { on, id, providerId, partnerId });
  await audit({ actor, action: on ? "sigma_panel.dns_link" : "sigma_panel.dns_unlink", entityType: "sigma_panel", entityId: id, metadata: { providerId } });
  return { ok: true };
}
export async function deletePanel(partnerId, id, actor) {
  const n = await fila.openCount(partnerId, id);
  if (n) throw new AppError(409, "SIGMA_PANEL_FILA", `Há ${n} renovação(ões) paga(s) na fila deste painel. Renove ou marque como feitas antes de remover.`);
  const [row] = await q(`DELETE FROM sigma_panels WHERE id=:id AND partner_id=:partnerId RETURNING name`, { id, partnerId });
  if (!row) throw new AppError(404, "NOT_FOUND", "Painel não encontrado.");
  await audit({ actor, action: "sigma_panel.delete", entityType: "sigma_panel", entityId: id, metadata: { name: row.name } });
  return { ok: true };
}

/* ---------- tela ---------- */
export async function overview(partnerId) {
  await closeLost(partnerId);
  const w = await workerAtual(partnerId);
  const panels = await listPanels(partnerId);
  const tasks = await q(`SELECT ${TASK} FROM sigma_tasks WHERE partner_id=:partnerId ORDER BY created_at DESC LIMIT 30`, { partnerId });
  return {
    worker: w && { computer: w.computer, state: w.alive ? "online" : "desligado", text: w.alive ? w.stateText : null, lastSeenAt: w.lastSeenAt, pairedAt: w.pairedAt },
    panels, tasks, renovacoes: await fila.recent(partnerId),
  };
}
export async function startPairing(partnerId, actor) {
  const code = Array.from({ length: 10 }, () => LETTERS[randomInt(LETTERS.length)]).join("");
  await q(`DELETE FROM sigma_workers WHERE partner_id=:partnerId AND token_hash IS NULL RETURNING id`, { partnerId });
  const [row] = await q(`INSERT INTO sigma_workers (partner_id, pair_hash, pair_expires_at, created_by) VALUES (:partnerId, :hash, now() + make_interval(mins => :min), :by) RETURNING pair_expires_at AS "expiresAt"`,
    { partnerId, hash: sha256(code), min: PAIR_MIN, by: actor?.id ? String(actor.id) : null });
  return { code, expiresAt: row.expiresAt };
}
export async function disconnect(partnerId, actor) {
  const rows = await q(`UPDATE sigma_workers SET revoked_at=now(), pair_hash=NULL WHERE partner_id=:partnerId AND revoked_at IS NULL RETURNING id`, { partnerId });
  await closeLost(partnerId);
  if (rows.length) await audit({ actor, action: "sigma_worker.disconnect", entityType: "partner", entityId: partnerId, metadata: { workers: rows.length } });
  return { ok: true };
}
/** Enfileira uma tarefa para o worker da conta. Uma ativa por worker: se já houver uma rodando, devolve essa. */
async function enqueue(partnerId, panelId, { id, kind }, actor) {
  await closeLost(partnerId);
  if (id) {
    const [same] = await q(`SELECT ${TASK}, partner_id AS "partnerId" FROM sigma_tasks WHERE id=:id`, { id });
    if (same) { if (same.partnerId !== partnerId || same.panelId !== panelId) throw new AppError(409, "SIGMA_BAD_ID", "Este pedido já foi usado."); const { partnerId: _p, ...t } = same; return t; }
  }
  const [panel] = await q(`SELECT status FROM sigma_panels WHERE id=:panelId AND partner_id=:partnerId`, { panelId, partnerId });
  if (!panel) throw new AppError(404, "NOT_FOUND", "Painel não encontrado.");
  if (panel.status !== "ativo") throw new AppError(409, "SIGMA_PANEL_INATIVO", "Este painel está inativo.");
  const w = await workerAtual(partnerId);
  if (!w?.alive) throw new AppError(409, "SIGMA_WORKER_OFFLINE", "O executor não está ligado.");
  const [made] = await q(`INSERT INTO sigma_tasks (id, partner_id, worker_id, panel_id, kind, actor_id, actor_name) VALUES (:id, :partnerId, :workerId, :panelId, :kind, :actorId, :actorName) ON CONFLICT DO NOTHING RETURNING ${TASK}`,
    { id: id || randomUUID(), partnerId, workerId: w.id, panelId, kind, actorId: actor?.id ? String(actor.id) : null, actorName: String(actor?.name || "").slice(0, 160) || null });
  if (!made) {
    // Pedido com id próprio (ex.: validar) e worker ocupado com outra tarefa: avisa que está ocupado.
    // Sem id (ex.: abrir/sincronizar), coalesce: devolve a tarefa que já está rodando, para não enfileirar outra.
    if (id) throw new AppError(409, "SIGMA_BUSY", "O executor já está com uma tarefa em andamento.");
    const [active] = await q(`SELECT ${TASK} FROM sigma_tasks WHERE worker_id=:wid AND estado IN ('aguardando','em_execucao') ORDER BY created_at LIMIT 1`, { wid: w.id });
    if (active) return active; throw new AppError(409, "SIGMA_BUSY", "O executor já está com uma tarefa em andamento.");
  }
  await audit({ actor, action: `sigma_task.${kind}`, entityType: "sigma_task", entityId: made.id, metadata: { panelId } });
  return made;
}
/** Valida só o login de um painel pelo worker. */
export const requestLogin = (partnerId, panelId, { id }, actor) => enqueue(partnerId, panelId, { id, kind: "validar_login" }, actor);

/** A tela chama ao ABRIR o painel: tenta o worker; se ele estiver desligado, devolve o acesso para o navegador sincronizar ali mesmo. */
export async function abrir(partnerId, panelId, actor) {
  await closeLost(partnerId);
  const [panel] = await q(`SELECT enc, status, auto_renovar AS "autoRenovar" FROM sigma_panels WHERE id=:panelId AND partner_id=:partnerId`, { panelId, partnerId });
  if (!panel) throw new AppError(404, "NOT_FOUND", "Painel não encontrado.");
  if (panel.status !== "ativo") throw new AppError(409, "SIGMA_PANEL_INATIVO", "Este painel está inativo.");
  const w = await workerAtual(partnerId); const naFila = await fila.waiting(partnerId, panelId);
  if (w?.alive) { const tarefa = await enqueue(partnerId, panelId, { kind: naFila ? "renovar" : "sincronizar" }, actor); return { modo: "worker", worker: { computer: w.computer }, tarefa }; }
  const cfg = open(panel.enc) || {};
  if (!cfg.url) throw new AppError(409, "SIGMA_PANEL_SEM_ACESSO", "Este painel não tem acesso salvo. Edite-o e informe URL, usuário e senha.");
  await audit({ actor, action: "sigma_panel.abrir_navegador", entityType: "sigma_panel", entityId: panelId, metadata: {} });
  return { modo: "navegador", acesso: { url: cfg.url, username: cfg.username || "", password: cfg.password || "" }, naFila };
}
/** Acesso do painel para a tela da própria conta entrar no Sigma por ela, sem PC executor. Fica na auditoria, sem a senha. */
export async function acesso(partnerId, panelId, actor) {
  const [panel] = await q(`SELECT enc, status FROM sigma_panels WHERE id=:panelId AND partner_id=:partnerId`, { panelId, partnerId });
  if (!panel) throw new AppError(404, "NOT_FOUND", "Painel não encontrado.");
  if (panel.status !== "ativo") throw new AppError(409, "SIGMA_PANEL_INATIVO", "Este painel está inativo.");
  const cfg = open(panel.enc) || {};
  if (!cfg.url || !cfg.password) throw new AppError(409, "SIGMA_PANEL_SEM_ACESSO", "Este painel não tem acesso salvo. Edite-o e informe endereço, usuário e senha.");
  await audit({ actor, action: "sigma_panel.acesso", entityType: "sigma_panel", entityId: panelId, metadata: { host: new URL(cfg.url).host } });
  return { url: cfg.url, username: cfg.username || "", password: cfg.password };
}
export const pegarPago = (partnerId, panelId, { auto }) => fila.take(partnerId, panelId, { auto });
export async function decidir(partnerId, itemId, { acao }, actor) {
  const f = await fila.decide(partnerId, itemId, acao);
  if (!f) throw new AppError(409, "SIGMA_ITEM_FECHADO", "Esta renovação já foi resolvida. Atualize a página.");
  await audit({ actor, action: `sigma_renewal.${acao}`, entityType: "sigma_renewal", entityId: itemId, metadata: { username: f.username } });
  return { ok: true };
}
export const fecharPago = (partnerId, itemId, body) => fila.settleOne(partnerId, itemId, body);
export async function task(partnerId, id) {
  await closeLost(partnerId);
  const [t] = await q(`SELECT ${TASK} FROM sigma_tasks WHERE id=:id AND partner_id=:partnerId`, { id, partnerId });
  if (!t) throw new AppError(404, "NOT_FOUND", "Tarefa não encontrada.");
  return t;
}

/* ---------- worker ---------- */
export async function pair({ code, computer }) {
  const token = randomToken();
  const partnerId = await sequelize.transaction(async (t) => {
    const [row] = await q(`SELECT id, partner_id AS "partnerId", created_by AS "createdBy" FROM sigma_workers WHERE pair_hash=:hash AND pair_expires_at > now() AND revoked_at IS NULL FOR UPDATE`, { hash: sha256(code.toUpperCase()) }, t);
    if (!row || !(await featureOn(FEATURE, row.partnerId))) throw new AppError(404, "SIGMA_BAD_CODE", "Código inválido ou vencido. Gere outro no Revenda Pro.");
    await q(`UPDATE sigma_workers SET revoked_at=now() WHERE partner_id=:partnerId AND id<>:id AND revoked_at IS NULL RETURNING id`, row, t);
    await q(`UPDATE sigma_workers SET token_hash=:token, pair_hash=NULL, pair_expires_at=NULL, computer=:computer, state='parado', paired_at=now(), last_seen_at=now() WHERE id=:id RETURNING id`, { id: row.id, token: sha256(token), computer }, t);
    await audit({ actor: { type: "partner", id: row.createdBy, partnerId: row.partnerId }, action: "sigma_worker.connect", entityType: "sigma_worker", entityId: row.id, metadata: { computer }, transaction: t });
    return row.partnerId;
  });
  await closeLost(partnerId);
  return { token };
}
export async function workerOf(token) {
  const [w] = token ? await q(`SELECT id, partner_id AS "partnerId" FROM sigma_workers WHERE token_hash=:hash AND revoked_at IS NULL`, { hash: sha256(token) }) : [];
  if (!w || !(await featureOn(FEATURE, w.partnerId))) throw gone();
  return w;
}
/** Sinal de vida + entrega de no máximo uma tarefa, com a credencial do painel decifrada. */
/** `ocupado`: só avisa que está vivo no meio de uma tarefa; não recebe outra. */
export async function beat(worker, { estado }) {
  await q(`UPDATE sigma_workers SET state=:estado, last_seen_at=now() WHERE id=:id RETURNING id`, { id: worker.id, estado });
  if (estado === "ocupado") return { tarefa: null };
  await closeLost(worker.partnerId);
  let [t] = await q(`SELECT id, panel_id AS "panelId", kind, estado FROM sigma_tasks WHERE worker_id=:id AND estado IN ('aguardando','em_execucao') ORDER BY created_at LIMIT 1`, { id: worker.id });
  if (!t) { // nada pedido na tela: há pagamento confirmado esperando?
    const panelId = await fila.duePanel(worker.partnerId);
    if (!panelId) return { tarefa: null };
    [t] = await q(`INSERT INTO sigma_tasks (id, partner_id, worker_id, panel_id, kind, actor_name) VALUES (:id, :partnerId, :workerId, :panelId, 'renovar', 'Pagamento confirmado') ON CONFLICT DO NOTHING RETURNING id, panel_id AS "panelId", kind, estado`, { id: randomUUID(), partnerId: worker.partnerId, workerId: worker.id, panelId });
    if (!t) return { tarefa: null };
  }
  const [panel] = await q(`SELECT enc, status, cap FROM sigma_panels WHERE id=:panelId AND partner_id=:partnerId`, { panelId: t.panelId, partnerId: worker.partnerId });
  const cfg = panel && panel.status === "ativo" ? open(panel.enc) : null;
  const encerrar = async (fim, motivo) => { await q(`UPDATE sigma_tasks SET estado=:fim, finished_at=now(), motivo=:motivo WHERE id=:id RETURNING id`, { id: t.id, fim, motivo }); if (t.kind === "renovar") await fila.settle(t.id, { motivo }); return { tarefa: null }; };
  if (!cfg?.url) return encerrar("cancelado", "O painel foi removido ou está inativo.");
  // Worker que voltou depois de já ter começado a renovar: não recebe a mesma tarefa de novo.
  if (t.kind === "renovar" && t.estado === "em_execucao" && await fila.started(t.id)) return encerrar("erro_comunicacao", "O executor parou no meio da tarefa.");
  const [mine] = await q(`UPDATE sigma_tasks SET estado='em_execucao', started_at=COALESCE(started_at, now()) WHERE id=:id AND estado=:estado RETURNING id`, { id: t.id, estado: t.estado });
  if (!mine) return { tarefa: null };
  const tarefa = { id: t.id, kind: t.kind, origin: cfg.url, username: cfg.username || "", password: cfg.password || "" };
  if (t.kind === "renovar") {
    if (t.estado === "aguardando") await fila.assign(t.id, worker.partnerId, t.panelId, panel.cap ?? 50);
    tarefa.itens = await fila.itemsOf(t.id);
  }
  return { tarefa };
}
/** O worker pede licença antes de renovar cada item. */
export const comecar = (worker, id, { item }) => fila.claim(worker, id, item);
export async function reportEstado(worker, id, { estado, texto }) {
  if (!ESTADOS.includes(estado)) throw new AppError(400, "SIGMA_ESTADO", "Estado inválido.");
  await q(`UPDATE sigma_tasks SET estado='em_execucao', motivo=COALESCE(:texto, motivo) WHERE id=:id AND worker_id=:wid AND estado='em_execucao' RETURNING id`, { id, wid: worker.id, texto: texto || null });
  return { ok: true };
}
export async function reportResultado(worker, id, { estado, report, motivo }) {
  if (!TERMINAIS.has(estado)) throw new AppError(400, "SIGMA_ESTADO", "Resultado precisa de um estado final.");
  const [t] = await q(`SELECT kind, panel_id AS "panelId", actor_id AS "actorId", actor_name AS "actorName" FROM sigma_tasks WHERE id=:id AND worker_id=:wid`, { id, wid: worker.id });
  if (!t) return { ok: true, ignored: true };
  const [saved] = await q(`UPDATE sigma_tasks SET estado=:estado, report=CAST(:report AS jsonb), motivo=:motivo, finished_at=now() WHERE id=:id AND (estado IN ('em_execucao','aguardando') OR (kind='renovar' AND estado='erro_comunicacao')) RETURNING id`,
    { id, estado, report: JSON.stringify(report || {}), motivo: motivo ? String(motivo).slice(0, 400) : null });
  if (!saved) return { ok: true, ignored: true };
  if (t.kind === "renovar") await fila.settle(id, { itens: report?.sync?.itens || [], motivo, recusada: estado === "cancelado" });
  await audit({ actor: { type: "partner", id: t.actorId, name: t.actorName, partnerId: worker.partnerId }, action: `sigma_task.${t.kind}.result`, entityType: "sigma_task", entityId: id, result: ["autenticacao_concluida", "concluido"].includes(estado) ? "success" : "failure", metadata: { panelId: t.panelId, estado } });
  return { ok: true };
}
