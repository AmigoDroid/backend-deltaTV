/*
 * Vencimento da ficha (DeltaTV) x vencimento no painel IPTV. Confere em segundo plano, avisa no sino e, quando a revenda manda, copia a data
 * do painel para a ficha. Nunca mexe no painel e nunca muda ficha sozinho.
 *
 * Só entram TVs em DNS ligado a um painel. A data vem do próprio servidor da lista (player_api), igual para todos os tipos de painel.
 *
 * O que NÃO pode acontecer, e onde está a trava:
 *  - apagar o mês de quem pagou e ainda não foi renovado no painel: HOLD ('fila' e 'falta') prende o cliente;
 *  - renovar em dobro quem já foi renovado à mão e está com um Pix em aberto: HOLD ('cobranca');
 *  - comparar com leitura velha: só vale leitura feita depois da última mudança da ficha, do último pagamento e da última TV ativada (FRESH);
 *  - gravar data que mudou enquanto a tela estava aberta: a data é relida e o UPDATE só vale se a ficha continua como a revenda viu;
 *  - servidor fora do ar ou usuário recusado virar "vencimento diferente": sem leitura não há comparação.
 * Baixar a data em mais de alguns dias não vem marcado na tela: pode ser quem pagou por fora e falta renovar no painel.
 */
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { decryptSecret } from "../../shared/crypto.js";
import { broadcastExpiryForClient } from "../clients/expiry-notice.service.js";
import { featureOn } from "../features/features.service.js";
import { alertPartner } from "../notifications/alerts.service.js";
import { lineProbe } from "./panel-renew.service.js";

export const FEATURE = "vencimentos-painel";
const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const isoDay = (sec) => new Date(sec * 1000).toLocaleDateString("en-CA", { timeZone: "America/Fortaleza" });
const TODAY = `(now() AT TIME ZONE 'America/Fortaleza')::date`;
const SMALL = 3;           // dias a menos que ainda são só acerto (painel soma 30 dias, a ficha soma 1 mês)
const NOTICE = 2;          // diferença mínima para tocar o sino; a de 1 dia aparece só na tela
const FAR = 5 * 366;       // painel que grava "2099" para quem não vence
const STALE_HOURS = 12; const PER_PARTNER = 300; const PER_ROUND = 2_000; const DOWN_AFTER = 5;

/* ------------------------------------------------------------------ leitura */

/** Fichas com TV em DNS ligado a painel: Map ficha principal -> linhas { username, password, providerId, baseUrl }. A última ativação de cada TV vale. */
async function linesOf(partnerId, only = null) {
  const rows = await q(`SELECT x.enc, x."providerId", x.main, d.base_url AS "baseUrl" FROM (
      SELECT DISTINCT ON (a.mac) a.mac, a.provider_id AS "providerId", a.credentials_enc AS enc, COALESCE(c.group_id, c.id) AS main FROM activations a
        JOIN reseller_clients c ON c.partner_id = a.partner_id AND c.mac = a.mac AND NOT c.is_trial
       WHERE a.partner_id = :partnerId AND a.status <> 'revoked' AND a.credentials_enc IS NOT NULL ${only ? "AND COALESCE(c.group_id, c.id) IN (:only)" : ""} ORDER BY a.mac, a.activated_at DESC) x
    JOIN partner_providers d ON d.id = x."providerId" AND d.partner_id = :partnerId AND d.deleted_at IS NULL AND d.status = 'active' AND (d.panel_id IS NOT NULL OR d.sigma_panel_id IS NOT NULL)`,
  { partnerId, only });
  const out = new Map();
  for (const r of rows) {
    let c; try { c = JSON.parse(decryptSecret(r.enc)); } catch { continue; }
    if (!c.username || !c.password) continue;
    const list = out.get(r.main) || out.set(r.main, []).get(r.main);
    if (!list.some((l) => l.providerId === r.providerId && l.username === c.username)) list.push({ providerId: r.providerId, baseUrl: r.baseUrl, username: String(c.username), password: String(c.password) });
  }
  return out;
}

/** Lê as linhas de um cliente. Uma linha sem leitura deixa o cliente sem leitura: metade da resposta não serve para mudar data. */
async function readClient(lines, down) {
  const dates = []; let refused = false;
  for (const l of lines) {
    if ((down.get(l.providerId) || 0) >= DOWN_AFTER) return null; // servidor fora: nem tenta, fica para a próxima rodada
    const r = await lineProbe(l.baseUrl, l.username, l.password);
    down.set(l.providerId, r.state === "fora" ? (down.get(l.providerId) || 0) + 1 : 0);
    if (r.state === "fora") return { situacao: "fora" };
    if (r.state === "recusada") { refused = true; continue; }
    if (r.until && r.until < Date.now() / 1000 + FAR * 86_400) dates.push(isoDay(r.until));
  }
  if (refused) return { situacao: "recusada" };
  const all = [...new Set(dates)].sort();
  return all.length ? { situacao: "lido", until: all[0], datas: all.length > 1 ? all.join(",") : null } : { situacao: "sem_venc" };
}
const names = (lines) => lines.map((l) => l.username).sort().join(", ").slice(0, 200);
const save = (partnerId, clientId, lines, r) => q(`INSERT INTO client_due_checks (client_id, partner_id, situacao, panel_until, datas, username, checked_at, read_at)
    SELECT id, partner_id, :situacao, CAST(:until AS date), :datas, :username, clock_timestamp(), CASE WHEN :ok THEN CAST(:at AS timestamptz) END FROM reseller_clients WHERE id = :clientId AND partner_id = :partnerId
  ON CONFLICT (client_id) DO UPDATE SET situacao = EXCLUDED.situacao, panel_until = EXCLUDED.panel_until, datas = EXCLUDED.datas, username = EXCLUDED.username, checked_at = EXCLUDED.checked_at, read_at = EXCLUDED.read_at RETURNING client_id`,
{ clientId, partnerId, situacao: r.situacao, until: r.until || null, datas: r.datas || null, username: names(lines), ok: r.situacao === "lido", at: r.at });
/** A hora da leitura é a de ANTES de perguntar: ficha mudada no meio torna a leitura velha. A hora é a do banco. */
const dbNow = async () => (await q(`SELECT clock_timestamp()::text AS at`))[0].at;

/* ------------------------------------------------------------------ comparação */

const MINE = (r) => `${r}.client_id IN (SELECT m.id FROM reseller_clients m WHERE m.partner_id = c.partner_id AND COALESCE(m.group_id, m.id) = COALESCE(c.group_id, c.id))`;
/** Por que esta ficha não pode ser sincronizada agora (null = pode). `panel`: expressão SQL com a data do painel. */
const HOLD = (panel) => `(SELECT CASE WHEN bool_or(r.status = 'paid' AND (r.line_status = 'queued' OR (r.line_status IS NULL AND r.paid_at > now() - interval '1 day'))) THEN 'fila'
      WHEN bool_or(r.status = 'paid' AND r.line_status IN ('manual', 'failed') AND r.renewed_until >= ${TODAY} AND r.renewed_until > ${panel} + 1) THEN 'falta'
      WHEN bool_or(r.status = 'pending' AND r.expires_at > now()) THEN 'cobranca' END
    FROM whatsapp_renewals r WHERE r.partner_id = c.partner_id AND ${MINE("r")})`;
const FRESH = `k.read_at > c.updated_at AND NOT EXISTS (SELECT 1 FROM whatsapp_renewals r WHERE r.partner_id = c.partner_id AND r.status = 'paid' AND r.updated_at > k.read_at AND ${MINE("r")})
  AND NOT EXISTS (SELECT 1 FROM activations a JOIN reseller_clients m ON m.partner_id = a.partner_id AND m.mac = a.mac WHERE a.partner_id = c.partner_id AND COALESCE(m.group_id, m.id) = COALESCE(c.group_id, c.id) AND a.activated_at > k.read_at AND a.status <> 'revoked')`;

async function differences(partnerId) {
  const rows = await q(`SELECT c.id AS "clientId", c.name, trim(c.mac) AS mac, k.username, to_char(c.due_date, 'YYYY-MM-DD') AS de, to_char(k.panel_until, 'YYYY-MM-DD') AS para,
      (k.panel_until - c.due_date)::int AS dias, k.datas, k.ignorado, k.avisado, k.read_at AS "lidoEm", ${HOLD("k.panel_until")} AS preso
    FROM client_due_checks k JOIN reseller_clients c ON c.id = k.client_id AND c.partner_id = k.partner_id
   WHERE k.partner_id = :partnerId AND k.situacao = 'lido' AND NOT c.is_trial AND c.due_date IS DISTINCT FROM k.panel_until AND ${FRESH}
   ORDER BY abs(COALESCE(k.panel_until - c.due_date, 0)) DESC, c.name LIMIT 2000`, { partnerId });
  return rows.map(({ datas, ...r }) => ({ ...r, datas: datas ? datas.split(",") : null,
    tipo: r.preso ? "preso" : !r.de ? "sem_data" : datas ? "misto" : r.dias < -SMALL ? "diminui" : "acerta" }));
}

const jobs = new Map(); // conferência em andamento: revenda -> { feitos, total }
/** Tela "Vencimentos": o que está diferente e o que não deu para comparar. Não consulta o painel. */
export async function overview(partnerId) {
  const [rows, [sum], semLeitura] = await Promise.all([differences(partnerId),
    q(`SELECT count(*)::int AS conferidos, max(checked_at) AS "ultima", count(*) FILTER (WHERE situacao = 'fora')::int AS fora, count(*) FILTER (WHERE situacao = 'sem_venc')::int AS "semVenc" FROM client_due_checks WHERE partner_id = :partnerId`, { partnerId }),
    q(`SELECT c.id AS "clientId", c.name, k.username, to_char(c.due_date, 'YYYY-MM-DD') AS de FROM client_due_checks k JOIN reseller_clients c ON c.id = k.client_id AND c.partner_id = k.partner_id
      WHERE k.partner_id = :partnerId AND k.situacao = 'recusada' AND NOT c.is_trial AND c.due_date >= ${TODAY} ORDER BY c.due_date LIMIT 100`, { partnerId })]);
  const vivos = rows.filter((r) => !r.ignorado).map(({ avisado: _a, ...r }) => r); const ignorados = rows.filter((r) => r.ignorado).map(({ avisado: _a, ...r }) => r);
  return { ...sum, andamento: jobs.get(partnerId) || null, diferentes: vivos, ignorados, recusados: semLeitura };
}

/* ------------------------------------------------------------------ conferência */

/** Confere os clientes de uma revenda. `force`: todos os que não foram lidos nos últimos 2 minutos; senão, só os que estão na hora. */
async function check(partnerId, { force = false, limit = PER_PARTNER } = {}) {
  if (jobs.has(partnerId)) return 0;
  const job = { feitos: 0, total: 0 }; jobs.set(partnerId, job);
  try {
    const lines = await linesOf(partnerId);
    // Saiu do painel, virou teste ou entrou em outro cliente: a leitura antiga não vale mais.
    const known = await q(`SELECT client_id AS id FROM client_due_checks WHERE partner_id = :partnerId`, { partnerId }); const gone = known.filter((k) => !lines.has(k.id)).map((k) => k.id);
    if (gone.length) await q(`DELETE FROM client_due_checks WHERE partner_id = :partnerId AND client_id IN (:gone) RETURNING client_id`, { partnerId, gone });
    if (!lines.size) return 0;
    const fresh = new Set((await q(`SELECT k.client_id AS id, k.username FROM client_due_checks k JOIN reseller_clients c ON c.id = k.client_id WHERE k.partner_id = :partnerId
        AND k.checked_at > now() - make_interval(mins => :mins) AND (k.situacao <> 'lido' OR (${FRESH}))`, { partnerId, mins: force ? 2 : STALE_HOURS * 60 })).filter((r) => r.username === names(lines.get(r.id) || [])).map((r) => r.id)); // trocou o usuário da lista: lê de novo
    const order = new Map((await q(`SELECT client_id AS id, extract(epoch FROM checked_at)::float8 AS at FROM client_due_checks WHERE partner_id = :partnerId`, { partnerId })).map((r) => [r.id, r.at]));
    const todo = [...lines.keys()].filter((id) => !fresh.has(id)).sort((a, b) => (order.get(a) || 0) - (order.get(b) || 0)).slice(0, limit);
    job.total = todo.length; const down = new Map(); let next = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (next < todo.length) {
        const id = todo[next]; next += 1; const at = await dbNow();
        const r = await readClient(lines.get(id), down); if (r) await save(partnerId, id, lines.get(id), { ...r, at });
        job.feitos += 1;
      }
    }));
    await notify(partnerId);
    return todo.length;
  } finally { jobs.delete(partnerId); }
}
/** "Conferir agora": responde na hora e continua em segundo plano; a tela acompanha pelo andamento. */
export function startCheck(partnerId) {
  if (!jobs.has(partnerId)) check(partnerId, { force: true, limit: 5_000 }).catch((e) => console.warn("[vencimentos] conferência:", e.message));
  return { ok: true };
}
export const checkNow = (partnerId, opts) => check(partnerId, opts); // rotina e testes

let rounding = false;
/** Rotina: revendas ativas que têm a novidade, poucas consultas por vez para não pesar no servidor da lista. */
export async function runDueChecks() {
  if (rounding) return 0;
  rounding = true; let done = 0;
  try {
    const partners = await q(`SELECT p.id FROM partners p WHERE p.status = 'active' AND (p.ends_at IS NULL OR p.ends_at > now()) AND EXISTS (SELECT 1 FROM partner_providers d WHERE d.partner_id = p.id AND d.deleted_at IS NULL AND (d.panel_id IS NOT NULL OR d.sigma_panel_id IS NOT NULL))
      ORDER BY (SELECT min(k.checked_at) FROM client_due_checks k WHERE k.partner_id = p.id) NULLS FIRST`);
    for (const { id } of partners) {
      if (done >= PER_ROUND) break;
      if (await featureOn(FEATURE, id)) done += await check(id).catch((e) => { console.warn("[vencimentos]", id, e.message); return 0; });
    }
  } finally { rounding = false; }
  return done;
}

/** Um aviso só, com a contagem, no máximo um por dia e só quando aparece diferença que ainda não foi avisada. */
async function notify(partnerId) {
  if (!(await featureOn(FEATURE, partnerId))) return;
  const rows = (await differences(partnerId)).filter((r) => !r.ignorado && !r.preso && r.de && (r.datas || Math.abs(r.dias) >= NOTICE));
  if (!rows.length) { await q(`UPDATE panel_alerts SET read_at = now(), updated_at = now() WHERE partner_id = :partnerId AND kind = 'due-sync' AND read_at IS NULL RETURNING id`, { partnerId }); return; }
  const mark = (r) => `${r.de}>${r.para}`;
  if (!rows.some((r) => r.avisado !== mark(r))) return;
  if ((await q(`SELECT 1 FROM panel_alerts WHERE partner_id = :partnerId AND kind = 'due-sync' AND created_at > now() - interval '20 hours' LIMIT 1`, { partnerId })).length) return;
  await q(`DELETE FROM panel_alerts WHERE partner_id = :partnerId AND kind = 'due-sync' AND read_at IS NULL RETURNING id`, { partnerId });
  const n = rows.length; const names = rows.slice(0, 3).map((r) => r.name).filter(Boolean).join(", ");
  const sent = await alertPartner(partnerId, { kind: "due-sync", severity: "important", link: "#/vencimentos", title: n === 1 ? "1 cliente com vencimento diferente do painel" : `${n} clientes com vencimento diferente do painel`,
    message: `${names}${n > 3 ? ` e mais ${n - 3}` : ""}. Toque para conferir e sincronizar as datas do Revenda Pro com o painel.` });
  if (sent) for (const r of rows) await q(`UPDATE client_due_checks SET avisado = :m WHERE client_id = :id RETURNING client_id`, { id: r.clientId, m: mark(r) });
}

/* ------------------------------------------------------------------ sincronizar */

const WHY = { fila: "Pagou e está na fila para renovar no painel.", falta: "Pagou e falta renovar no painel: renove lá primeiro.", cobranca: "Tem uma cobrança em aberto: espere o pagamento ou cancele a cobrança.",
  mudou: "A data mudou enquanto a tela estava aberta. Confira de novo.", fora: "O servidor não respondeu agora.", recusada: "O servidor não aceita mais este usuário.", sumiu: "Cliente não encontrado." };
/**
 * Copia a data do painel para a ficha. `de` e `para` são o que a revenda viu: se algo mudou, não grava.
 * `lido`: a data acabou de ser lida na lista do painel (telas de clientes do painel) ou é um "desfazer"; não consulta o servidor outra vez.
 */
export async function apply(partnerId, items, { lido = false } = {}, actor) {
  const ids = [...new Set(items.map((i) => i.clientId))];
  const main = new Map((await q(`SELECT c.id, COALESCE(c.group_id, c.id) AS main, m.name, trim(m.mac) AS mac FROM reseller_clients c JOIN reseller_clients m ON m.id = COALESCE(c.group_id, c.id) AND m.partner_id = c.partner_id
    WHERE c.partner_id = :partnerId AND c.id IN (:ids)`, { partnerId, ids })).map((r) => [r.id, r]));
  const mains = [...new Set([...main.values()].map((m) => m.main))];
  const lines = lido || !mains.length ? new Map() : await linesOf(partnerId, mains); const down = new Map(); const out = []; const seen = new Set();
  const one = async (i) => {
    const m = main.get(i.clientId); if (!m) return "sumiu";
    if (seen.has(m.main)) return null; seen.add(m.main); // duas TVs do mesmo cliente: uma vez só
    if (!lido) {
      const ls = lines.get(m.main); if (!ls) return "sumiu";
      const at = await dbNow(); const r = await readClient(ls, down); if (!r) return "fora";
      await save(partnerId, m.main, ls, { ...r, at }); if (r.situacao !== "lido") return r.situacao === "sem_venc" ? "mudou" : r.situacao;
      if (r.until !== i.para) return "mudou";
    }
    const [done] = await q(`UPDATE reseller_clients c SET due_date = CAST(:para AS date), updated_at = now() WHERE c.id = :id AND c.partner_id = :partnerId AND (:lido OR NOT c.is_trial) AND c.due_date IS NOT DISTINCT FROM CAST(:de AS date)
        AND ${HOLD("CAST(:para AS date)")} IS NULL RETURNING c.id`, { id: m.main, partnerId, de: i.de, para: i.para, lido });
    if (!done) return (await q(`SELECT ${HOLD("CAST(:para AS date)")} AS h FROM reseller_clients c WHERE c.id = :id`, { id: m.main, para: i.para }))[0]?.h || "mudou";
    if (i.para) await q(`UPDATE client_due_checks SET read_at = clock_timestamp(), avisado = NULL WHERE client_id = :id AND panel_until = CAST(:para AS date) RETURNING client_id`, { id: m.main, para: i.para });
    broadcastExpiryForClient(partnerId, m.mac);
    await audit({ actor, action: "client.due.sync", entityType: "reseller_client", entityId: m.main, metadata: { de: i.de, para: i.para } });
    return "ok";
  };
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => { while (next < items.length) { const i = items[next]; next += 1; const r = await one(i); if (r) out.push({ clientId: i.clientId, name: main.get(i.clientId)?.name || null, de: i.de, para: i.para, ok: r === "ok", motivo: r === "ok" ? null : WHY[r] }); } }));
  await notify(partnerId).catch(() => {});
  return { ok: out.filter((x) => x.ok).length, itens: out };
}
/** Cliente com data combinada diferente de propósito: some da lista e do sino até a revenda voltar atrás. */
export async function ignore(partnerId, clientId, on) {
  const r = await q(`UPDATE client_due_checks SET ignorado = :on, avisado = NULL WHERE partner_id = :partnerId AND client_id = :clientId RETURNING client_id`, { partnerId, clientId, on });
  if (!r.length) throw new AppError(404, "NOT_FOUND", "Cliente não encontrado.");
  await notify(partnerId).catch(() => {});
  return { ok: true };
}
