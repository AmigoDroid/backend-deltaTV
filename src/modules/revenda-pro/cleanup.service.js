import { QueryTypes } from "sequelize";
import { sequelize, PlatformSetting } from "../../db/models/index.js";
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { alertLater, day } from "../notifications/alerts.service.js";
import { deletePartnerAsSuper } from "../admin-deletion.service.js";
import { DELTATV_NETWORK } from "./network.service.js";

/**
 * Limpeza automática das revendas vencidas, configurada por rede (`owner`: id do Admin; null = rede DeltaTV). Desligada até
 * alguém ligar, e a regra de uma rede nunca alcança outra. A conta vai para a Lixeira; só com `wipe` os clientes e as TVs
 * são apagados de vez.
 */
export const CLEANUP_DEFAULTS = Object.freeze({ enabled: false, everyDays: 1, trialDays: 15, paidDays: null, wipe: false });
const MAX_PER_RUN = 200;
const HOUR = 4; // a partir das 4h da manhã, horário de Brasília
const DAY = 86_400_000;
const select = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
const keyOf = (owner) => `revenda_cleanup:${owner ?? "deltatv"}`;
const entityOf = (owner) => owner ?? DELTATV_NETWORK;

const localDay = (at) => new Date(at).toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
const localHour = (at) => Number(new Date(at).toLocaleString("en-US", { timeZone: "America/Sao_Paulo", hour: "2-digit", hourCycle: "h23" }));
/** Dia (AAAA-MM-DD) da próxima limpeza: nunca no mesmo dia em que a regra mudou; depois, a cada `everyDays`. */
export function nextRunDay({ enabled, everyDays, changedAt, lastRunAt }) {
  if (!enabled) return null;
  const plus = (at, days) => new Date(Date.parse(`${localDay(at)}T12:00:00Z`) + days * DAY).toISOString().slice(0, 10);
  const first = plus(changedAt ?? Date.now(), 1);
  return lastRunAt ? [first, plus(lastRunAt, everyDays)].sort()[1] : first;
}
export const isDue = (state, now = Date.now()) => { const next = nextRunDay(state); return Boolean(next) && next <= localDay(now) && localHour(now) >= HOUR; };

async function stateOf(owner, transaction) {
  return { ...CLEANUP_DEFAULTS, changedAt: null, lastRunAt: null, lastRun: null, ...((await PlatformSetting.findByPk(keyOf(owner), { transaction }))?.value ?? {}) };
}

// Contas que já podem sair: painel sem funcionar (a carência acabou) e vencidas há mais dias do que o limite do tipo dela.
// Quem foi tirado da Lixeira ganha o prazo inteiro de novo, contado da restauração.
const LIMIT = `(CASE p.panel_plan WHEN 'trial' THEN CAST(:trialDays AS int) ELSE CAST(:paidDays AS int) END) * interval '1 day'`;
const ELIGIBLE = `p.panel_plan IS NOT NULL AND p.status<>'deleted' AND NOT p.revenda_house AND p.owner_admin_id IS NOT DISTINCT FROM CAST(:owner AS uuid)
  AND p.ends_at + (CASE WHEN p.panel_plan='paid' THEN COALESCE(p.panel_grace_days,0) ELSE 0 END) * interval '1 day' <= now()
  AND p.ends_at < now() - ${LIMIT}
  AND NOT EXISTS (SELECT 1 FROM audit_logs l WHERE l.entity_type='partner' AND l.entity_id=CAST(p.id AS text) AND l.action='partner.restore.admin' AND l.created_at >= now() - ${LIMIT})`;
/** Motivo para NÃO apagar a conta `p` numa limpeza: tem crédito ou pagamento em andamento. */
export const KEEP = `CASE
  WHEN COALESCE((SELECT balance FROM credit_wallets w WHERE w.partner_id=p.id),0) > 0 THEN 'credits'
  WHEN EXISTS (SELECT 1 FROM revenda_pro_orders o WHERE o.partner_id=p.id AND (o.status IN ('claimed','waiting') OR (o.status='pending' AND o.created_at > now() - interval '7 days'))) THEN 'payment'
  WHEN EXISTS (SELECT 1 FROM revenda_pro_orders o WHERE o.seller_partner_id=p.id AND o.status IN ('claimed','waiting')) THEN 'payment'
  WHEN EXISTS (SELECT 1 FROM pix_charges c WHERE c.partner_id=p.id AND c.status IN ('pending','review')) THEN 'payment' END`;
const params = (owner, { trialDays, paidDays }) => ({ owner: owner ?? null, trialDays: trialDays ?? null, paidDays: paidDays ?? null });
const childrenOf = (ids, transaction) => (ids.length ? select(`SELECT parent_partner_id AS parent, id FROM partners WHERE parent_partner_id IN (:ids) AND status<>'deleted'`, { ids }, transaction) : []);

/** Quem sai agora (de baixo para cima na rede) e quem fica, com o motivo. */
async function planOf(owner, rules) {
  const rows = await select(`SELECT p.id, p.name, p.contact_email AS email, p.panel_plan AS plan, p.ends_at AS "endsAt", ${KEEP} AS keep,
      floor(extract(epoch FROM now() - p.ends_at) / 86400)::int AS days,
      (SELECT count(*)::int FROM reseller_clients c WHERE c.partner_id=p.id) AS clients,
      (SELECT count(*)::int FROM activations a WHERE a.partner_id=p.id AND a.status<>'revoked') AS devices
    FROM partners p WHERE ${ELIGIBLE} ORDER BY p.ends_at, p.id`, params(owner, rules));
  const children = new Map();
  for (const c of await childrenOf(rows.map((r) => r.id))) children.set(c.parent, [...(children.get(c.parent) ?? []), c.id]);
  // Uma conta só sai se todas as revendas abaixo dela também saírem (e antes dela).
  const due = []; const gone = new Set();
  let left = rows.filter((r) => !r.keep), found = true;
  while (found) {
    found = false;
    for (const r of left) if ((children.get(r.id) ?? []).every((id) => gone.has(id))) { due.push(r); gone.add(r.id); found = true; }
    left = left.filter((r) => !gone.has(r.id));
  }
  return { due, kept: rows.filter((r) => !gone.has(r.id)).map((r) => ({ ...r, keep: r.keep ?? "network" })) };
}

const brief = ({ id, name, email, plan, endsAt, days, clients, devices, keep }) => ({ id, name, email, plan, endsAt, days, clients, devices, ...(keep ? { keep } : {}) });
export async function previewCleanup(owner, rules) {
  const { due, kept } = await planOf(owner, rules);
  const sum = (key) => due.reduce((total, r) => total + r[key], 0);
  return { total: due.length, clients: sum("clients"), devices: sum("devices"), due: due.slice(0, 100).map(brief), keptTotal: kept.length, kept: kept.slice(0, 50).map(brief) };
}

export async function cleanupSettings(owner) {
  const state = await stateOf(owner);
  const history = await select(`SELECT created_at AS at, metadata FROM audit_logs WHERE action='revenda.cleanup.run' AND entity_id=:id ORDER BY created_at DESC LIMIT 10`, { id: entityOf(owner) });
  const { enabled, everyDays, trialDays, paidDays, wipe, lastRunAt } = state;
  return { enabled, everyDays, trialDays, paidDays, wipe, lastRunAt, nextRunDay: nextRunDay(state), preview: await previewCleanup(owner, state),
    history: history.map(({ at, metadata: m }) => ({ at, deleted: m.deleted, failed: m.failed, names: m.names ?? [], manual: Boolean(m.manual), wipe: Boolean(m.wipe) })) };
}

export async function saveCleanup(owner, input, actor) {
  if (input.enabled && input.trialDays == null && input.paidDays == null) throw new AppError(422, "CLEANUP_EMPTY", "Escolha pelo menos um tipo de revenda para a limpeza: em teste ou paga.");
  await sequelize.transaction(async (transaction) => {
    const old = await stateOf(owner, transaction);
    await PlatformSetting.upsert({ key: keyOf(owner), value: { ...old, ...input, changedAt: new Date().toISOString() } }, { transaction });
    await audit({ actor, action: "revenda.cleanup.settings", entityType: "revenda_network", entityId: entityOf(owner), metadata: input, transaction });
  });
  return cleanupSettings(owner);
}

const SYSTEM = { type: "system", id: null, role: "superadmin", name: "Limpeza automática" };
const running = new Set();

/** Faz a limpeza de uma rede. Cada conta é conferida de novo, já travada: quem renovou nesse meio tempo fica. */
export async function runCleanup(owner, { actor = SYSTEM, manual = false } = {}) {
  const key = keyOf(owner);
  if (running.has(key)) throw new AppError(409, "CLEANUP_RUNNING", "A limpeza desta rede já está em andamento.");
  running.add(key);
  try {
    const state = await stateOf(owner);
    const { due } = await planOf(owner, state);
    const names = []; let deleted = 0, failed = 0, skipped = 0;
    for (const r of due.slice(0, MAX_PER_RUN)) {
      try {
        await deletePartnerAsSuper(r.id, { confirmation: r.name, deleteClients: state.wipe, deleteDevices: state.wipe,
          reason: `Limpeza automática: ${r.plan === "trial" ? "teste vencido" : "painel vencido"} há ${r.days} dia(s)` }, actor, owner ?? null, null, async (partner, transaction) => {
          const [ok] = await select(`SELECT ${KEEP} AS keep FROM partners p WHERE p.id=:id AND ${ELIGIBLE}`, { id: partner.id, ...params(owner, state) }, transaction);
          if (!ok || ok.keep || (await childrenOf([partner.id], transaction)).length) throw new AppError(409, "CLEANUP_SKIPPED", "A conta mudou e não será apagada.");
        });
        deleted += 1; if (names.length < 100) names.push(r.name);
      } catch (e) {
        if (["CLEANUP_SKIPPED", "ALREADY_DELETED"].includes(e.code)) skipped += 1;
        else { failed += 1; console.warn(`[limpeza] ${r.id}: ${e.message}`); }
      }
    }
    const at = new Date().toISOString();
    await PlatformSetting.upsert({ key, value: { ...(await stateOf(owner)), lastRunAt: at } });
    if (deleted || failed || manual) await audit({ actor, action: "revenda.cleanup.run", entityType: "revenda_network", entityId: entityOf(owner), metadata: { deleted, failed, skipped, names, manual, wipe: state.wipe } });
    return { deleted, failed, more: due.length > MAX_PER_RUN };
  } finally { running.delete(key); }
}

/** Avisa no painel da revenda, até 3 dias antes de ela poder ser apagada. */
async function warnSoon(owner, state) {
  const ahead = (days) => (days == null ? null : Math.max(0, days - 3));
  const { due } = await planOf(owner, { trialDays: ahead(state.trialDays), paidDays: ahead(state.paidDays) });
  for (const r of due) {
    const limit = r.plan === "trial" ? state.trialDays : state.paidDays;
    const at = new Date(new Date(r.endsAt).getTime() + limit * DAY);
    if (at <= new Date()) continue; // já passou do limite: sai nesta limpeza
    alertLater(r.id, { kind: "expiry", severity: "important", link: "#/creditos", key: `cleanup:${new Date(r.endsAt).toISOString()}`,
      title: "Sua conta pode ser apagada", message: `O seu painel está vencido. Renove até ${day(at)} para não perder a conta e os clientes cadastrados.` });
  }
}

/** Chamado de hora em hora pelo agendador. */
export async function runDueCleanups(now = Date.now()) {
  const rows = await select(`SELECT key, value FROM platform_settings WHERE key LIKE 'revenda_cleanup:%' AND value->>'enabled'='true'`, {});
  const done = [];
  for (const { key, value } of rows) {
    const id = key.slice("revenda_cleanup:".length), owner = id === "deltatv" ? null : id;
    const state = { ...CLEANUP_DEFAULTS, ...value };
    try {
      await warnSoon(owner, state);
      if (isDue(state, now)) done.push({ owner, ...(await runCleanup(owner)) });
    } catch (e) { console.warn(`[limpeza] ${key}: ${e.message}`); }
  }
  return done;
}
