/*
 * Fila de renovações PAGAS do Sigma residencial. Só entra aqui quem teve o pagamento confirmado (whatsapp_renewals 'paid'); o worker nunca
 * renova alguém por estar vencido.
 *
 *   fila → enviado (foi numa tarefa) → executando (o worker pediu licença para ESTE item) → renovado | conferir | falhou
 *
 * Dinheiro: a licença vale uma vez. Item que parou em 'executando' pode ter sido renovado: vira 'conferir' e não se repete sozinho. Item que
 * parou em 'enviado' com certeza não foi mexido: volta para a fila, até 3 vezes.
 *
 * Renovação à mão: a fila guarda o vencimento da hora do pagamento (base_until). Quem renova compara antes: se avançou depois disso, a
 * revenda já renovou no Sigma e nenhum crédito é gasto; na dúvida vira 'conferir', e só a revenda decide (decide).
 *
 * Sem PC executor, quem renova é o navegador da revenda com o painel aberto: pega UM item por vez (take), já com a licença, e responde
 * (settleOne). Nesse caso task_id fica nulo e a `vez` (attempts) amarra a resposta à licença dada.
 */
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";

const q = (sql, replacements = {}, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
const MAX_TRIES = 3; const BACK_MIN = 15;
const WAIT = "Na fila do Sigma";

/** Pagamento confirmado de uma linha cujo DNS é de um painel Sigma: põe na fila. null = o DNS não é de um painel Sigma. */
export async function queuePaid(partnerId, providerId, { renewalId, username, months, until, retry = false, readBase = null }) {
  const [p] = await q(`SELECT s.id, s.name, s.status, s.auto_renovar AS auto, s.cap,
      EXISTS (SELECT 1 FROM sigma_workers w WHERE w.partner_id=s.partner_id AND w.revoked_at IS NULL AND w.last_seen_at > now() - interval '60 seconds') AS online
    FROM partner_providers d JOIN sigma_panels s ON s.id=d.sigma_panel_id AND s.partner_id=d.partner_id WHERE d.id=:providerId AND d.partner_id=:partnerId AND d.panel_id IS NULL`, { providerId, partnerId });
  if (!p) return null;
  if (!renewalId) return { status: "manual", reason: `O painel “${p.name}” só renova pagamentos confirmados.` };
  const base = retry || !readBase ? null : await readBase().catch(() => null); // sem resposta do servidor: fica a comparação com a data paga
  const [row] = await q(`INSERT INTO sigma_renewals (partner_id, panel_id, renewal_id, username, months, paid_until, retry, base_until)
      SELECT :partnerId, :panelId, r.id, :username, :months, CAST(:until AS date), :retry, to_timestamp(:base) FROM whatsapp_renewals r WHERE r.id=:renewalId AND r.partner_id=:partnerId AND r.status='paid'
    ON CONFLICT (renewal_id, username) DO UPDATE SET panel_id=EXCLUDED.panel_id, updated_at=now(),
      -- tentar de novo só recomeça o que terminou sem renovar; o que está em andamento ou já renovou fica como está
      status=CASE WHEN sigma_renewals.status IN ('falhou','conferir','cancelado') THEN 'fila' ELSE sigma_renewals.status END,
      attempts=CASE WHEN sigma_renewals.status IN ('falhou','conferir','cancelado') THEN 0 ELSE sigma_renewals.attempts END,
      task_id=CASE WHEN sigma_renewals.status IN ('falhou','conferir','cancelado') THEN NULL ELSE sigma_renewals.task_id END,
      retry=sigma_renewals.retry OR sigma_renewals.status IN ('falhou','conferir'), next_at=now(), reason=NULL, force=false
    RETURNING status, panel_until AS until`, { partnerId, panelId: p.id, renewalId, username, months, until: until || null, retry, base });
  if (!row) return { status: "manual", reason: "O pagamento não está confirmado." };
  if (row.status === "renovado") return { status: "renewed", already: true, verified: true };
  const reason = p.status !== "ativo" ? `${WAIT}: o painel “${p.name}” está inativo. Ative em Painéis.` : !p.auto || p.cap < 1 ? `${WAIT}: abra Painéis → Sigma e toque em “Renovar pagos agora”.`
    : p.online ? `${WAIT}: o PC executor vai renovar em instantes.` : `${WAIT}: renova com o Revenda Pro aberto e o Sigma conectado. Abra o painel “${p.name}” para renovar agora.`;
  return { status: "queued", reason };
}

/** Painel com pagos esperando que o worker já pode pegar sozinho. */
export async function duePanel(partnerId) {
  return (await q(`SELECT s.id FROM sigma_renewals f JOIN sigma_panels s ON s.id=f.panel_id WHERE f.partner_id=:partnerId AND f.status='fila' AND f.next_at <= now() AND s.status='ativo' AND s.auto_renovar AND s.cap > 0
    ORDER BY f.created_at LIMIT 1`, { partnerId }))[0]?.id || null;
}
export const waiting = async (partnerId, panelId) => (await q(`SELECT count(*)::int AS n FROM sigma_renewals WHERE partner_id=:partnerId AND panel_id=:panelId AND status='fila'`, { partnerId, panelId }))[0].n;
export const openCount = async (partnerId, panelId) => (await q(`SELECT count(*)::int AS n FROM sigma_renewals WHERE partner_id=:partnerId AND panel_id=:panelId AND status IN ('fila','enviado','executando')`, { partnerId, panelId }))[0].n;

/** O que quem renova precisa para não repetir. Dois pagamentos do mesmo cliente: o que já renovamos por um não conta como "renovado à mão" para o outro. */
const GUARD = `EXTRACT(EPOCH FROM COALESCE((SELECT max(o.panel_until) FROM sigma_renewals o WHERE o.panel_id=sigma_renewals.panel_id AND o.username=sigma_renewals.username AND o.id<>sigma_renewals.id
    AND o.status='renovado' AND o.updated_at > sigma_renewals.created_at), base_until))::float8 AS "baseAte", EXTRACT(EPOCH FROM created_at)::float8 AS "pagoEm", force AS forcar,
  EXISTS (SELECT 1 FROM sigma_renewals o WHERE o.panel_id=sigma_renewals.panel_id AND o.username=sigma_renewals.username AND o.id<>sigma_renewals.id AND o.updated_at > sigma_renewals.created_at
    AND (o.status='cancelado' OR (o.status='renovado' AND o.panel_until IS NULL))) AS incerto`; // outro pagamento foi marcado como feito à mão: não dá para saber de qual dos dois é o avanço
/** Entrega: marca os itens desta tarefa e devolve o que o worker precisa saber. */
export async function assign(taskId, partnerId, panelId, cap) {
  await q(`UPDATE sigma_renewals SET status='enviado', task_id=:taskId, attempts=attempts+1, updated_at=now() WHERE id IN (
      SELECT f.id FROM sigma_renewals f JOIN whatsapp_renewals r ON r.id=f.renewal_id AND r.status='paid'
       WHERE f.partner_id=:partnerId AND f.panel_id=:panelId AND f.status='fila' ORDER BY f.created_at LIMIT :cap FOR UPDATE OF f SKIP LOCKED) RETURNING id`, { taskId, partnerId, panelId, cap: Math.max(1, cap) });
}
export const itemsOf = (taskId) => q(`SELECT id, username, months, to_char(paid_until, 'YYYY-MM-DD') AS "pagoAte", retry AS "conferirAntes", ${GUARD} FROM sigma_renewals WHERE task_id=:taskId AND status='enviado' ORDER BY created_at`, { taskId });
export const started = async (taskId) => (await q(`SELECT 1 FROM sigma_renewals WHERE task_id=:taskId AND status <> 'enviado' LIMIT 1`, { taskId })).length > 0;

/** Licença para renovar UM item, dada uma vez só. */
export async function claim(worker, taskId, itemId) {
  const rows = await q(`UPDATE sigma_renewals f SET status='executando', updated_at=now() FROM sigma_tasks t, whatsapp_renewals r
    WHERE f.id=:itemId AND f.task_id=:taskId AND f.status='enviado' AND t.id=f.task_id AND t.worker_id=:workerId AND t.estado='em_execucao' AND r.id=f.renewal_id AND r.status='paid' RETURNING f.id`,
  { itemId, taskId, workerId: worker.id });
  return { ok: rows.length > 0 };
}

/** Fecha os itens de uma tarefa que terminou (ou se perdeu). */
export async function settle(taskId, { itens = [], motivo = "", recusada = false } = {}) {
  const rows = await q(`SELECT id, renewal_id AS "renewalId", status, attempts FROM sigma_renewals WHERE task_id=:taskId AND status IN ('enviado','executando','conferir')`, { taskId });
  const said = new Map(itens.map((i) => [i.id, i])); const touched = new Set();
  for (const f of rows) {
    const i = said.get(f.id); let status; let reason = i?.motivo || motivo || null; let until = null;
    if (i && i.r !== "adiado") { // só vale resposta de item que teve licença
      if (f.status === "enviado") { status = "fila"; }
      else { status = i.r; if (status === "renovado") { until = i.until || null; reason = i.motivo || null; } }
    } else if (f.status === "conferir") continue;
    else if (f.status === "executando" && !i) { status = "conferir"; reason = "O PC executor parou no meio desta renovação. Confira no Sigma antes de tentar de novo."; }
    else if (recusada) status = "falhou";
    else { status = "fila"; }
    if (status === "fila" && f.attempts >= MAX_TRIES) { status = "falhou"; reason = `Tentei ${MAX_TRIES} vezes. ${reason || "O PC executor não conseguiu renovar."}`; }
    const done = await q(`UPDATE sigma_renewals SET status=:status, reason=:reason, panel_until=to_timestamp(:until), next_at=now() + make_interval(mins => :mins), task_id=CASE WHEN :back THEN NULL ELSE task_id END, updated_at=now()
      WHERE id=:id AND status=:from RETURNING id`, { id: f.id, status, from: f.status, reason: reason ? String(reason).slice(0, 400) : null, until, back: status === "fila", mins: status === "fila" ? BACK_MIN : 0 });
    if (done.length && status !== "fila") touched.add(f.renewalId);
  }
  for (const id of touched) await finish(id);
}

/** Navegador: pega o próximo pago, já com a licença. `auto`: sem clique; só com a opção ligada e sem PC executor trabalhando. */
export async function take(partnerId, panelId, { auto = false }) {
  const [item] = await q(`UPDATE sigma_renewals SET status='executando', task_id=NULL, attempts=attempts+1, updated_at=now() WHERE id=(
      SELECT f.id FROM sigma_renewals f JOIN sigma_panels s ON s.id=f.panel_id JOIN whatsapp_renewals r ON r.id=f.renewal_id AND r.status='paid'
       WHERE f.partner_id=:partnerId AND f.panel_id=:panelId AND f.status='fila' AND s.status='ativo'
         AND (NOT :auto OR (f.next_at <= now() AND s.auto_renovar AND s.cap > 0
           AND NOT EXISTS (SELECT 1 FROM sigma_workers w WHERE w.partner_id=f.partner_id AND w.revoked_at IS NULL AND w.last_seen_at > now() - interval '60 seconds')))
       ORDER BY f.next_at, f.created_at LIMIT 1 FOR UPDATE OF f SKIP LOCKED)
    RETURNING id, attempts AS vez, username, months, to_char(paid_until, 'YYYY-MM-DD') AS "pagoAte", retry AS "conferirAntes", ${GUARD}`, { partnerId, panelId, auto });
  return { item: item || null };
}
/** Resposta do navegador para o item que ele pegou. Repetida, ou de uma licença antiga: ignorada. */
export async function settleOne(partnerId, id, { vez, r, until = null, motivo = "" }) {
  const back = r === "adiado" && vez < MAX_TRIES; const status = r !== "adiado" ? r : back ? "fila" : "falhou";
  const reason = r === "adiado" && !back ? `Tentei ${MAX_TRIES} vezes. ${motivo}` : motivo || null;
  const [f] = await q(`UPDATE sigma_renewals SET status=:status, reason=:reason, panel_until=to_timestamp(:until), next_at=now() + make_interval(mins => :mins), updated_at=now()
    WHERE id=:id AND partner_id=:partnerId AND task_id IS NULL AND attempts=:vez AND (status='executando' OR (status='conferir' AND :r <> 'adiado')) RETURNING renewal_id AS "renewalId"`,
  { id, partnerId, vez, r, status, reason: reason ? String(reason).slice(0, 400) : null, until: r === "renovado" ? until : null, mins: back ? BACK_MIN : 0 });
  if (!f) return { ok: true, ignored: true };
  if (!back) await finish(f.renewalId);
  return { ok: true };
}
async function finish(renewalId) {
  const { finishQueued } = await import("../whatsapp/renew.service.js"); // import tardio: renew.service também usa este arquivo
  await finishQueued(renewalId).catch((e) => console.warn("[sigma] aviso da renovação:", e.message));
}

/** A revenda conferiu no Sigma e decidiu: `feito` (já está renovado) ou `renovar` (renova mesmo assim). */
export async function decide(partnerId, id, acao) {
  const [f] = await q(`UPDATE sigma_renewals f SET status=:status, reason=:reason, force=:force, retry=false, attempts=0, task_id=NULL, next_at=now(), updated_at=now() FROM whatsapp_renewals r
    WHERE f.id=:id AND f.partner_id=:partnerId AND f.status IN ('conferir','falhou') AND r.id=f.renewal_id AND r.status='paid' AND r.line_status <> 'renewed' RETURNING f.renewal_id AS "renewalId", f.username`,
  { id, partnerId, status: acao === "feito" ? "renovado" : "fila", force: acao === "renovar", reason: acao === "feito" ? "Marcado como renovado pela revenda." : null });
  if (!f) return null;
  if (acao === "feito") await finish(f.renewalId);
  else await q(`UPDATE whatsapp_renewals SET line_status='queued', line_error=NULL, updated_at=now() WHERE id=:id AND line_status IN ('manual','failed') RETURNING id`, { id: f.renewalId });
  return f;
}

/** Tarefa já encerrada com item ainda aberto (o servidor caiu entre uma coisa e outra): fecha agora. */
export async function sweepOrphans() {
  const rows = await q(`SELECT DISTINCT t.id, t.motivo FROM sigma_renewals f JOIN sigma_tasks t ON t.id=f.task_id WHERE f.status IN ('enviado','executando') AND t.finished_at < now() - interval '2 minutes' LIMIT 50`);
  for (const t of rows) await settle(t.id, { motivo: t.motivo || "" });
  const closed = await q(`UPDATE sigma_renewals SET status='conferir', reason='A página foi fechada no meio desta renovação. Confira no Sigma antes de tentar de novo.', updated_at=now()
    WHERE status='executando' AND task_id IS NULL AND updated_at < now() - interval '5 minutes' RETURNING renewal_id AS "renewalId"`);
  for (const f of closed) await finish(f.renewalId);
}

/** A revenda renovou à mão: o que ainda não começou sai da fila. */
export const cancelQueued = (renewalId) => q(`UPDATE sigma_renewals SET status='cancelado', updated_at=now() WHERE renewal_id=:renewalId AND status IN ('fila','enviado','conferir','falhou') RETURNING id`, { renewalId });
export const linesOf = (renewalId) => q(`SELECT username, status, reason FROM sigma_renewals WHERE renewal_id=:renewalId AND status <> 'cancelado' ORDER BY created_at`, { renewalId });
export const recent = (partnerId) => q(`SELECT f.id, f.panel_id AS "panelId", f.username, r.client_name AS name, f.months, f.status, f.reason, f.panel_until AS until, r.paid_at AS "paidAt" FROM sigma_renewals f JOIN whatsapp_renewals r ON r.id=f.renewal_id
  WHERE f.partner_id=:partnerId AND (f.status IN ('fila','enviado','executando','conferir','falhou') OR f.updated_at > now() - interval '2 days') AND f.status <> 'cancelado' ORDER BY (f.status IN ('renovado')), f.created_at DESC LIMIT 60`, { partnerId });
