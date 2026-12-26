import { QueryTypes } from "sequelize";
import { sequelize, PlatformSetting } from "../../db/models/index.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { alertLater, day, money, months as nMonths } from "../notifications/alerts.service.js";
import { endOfDay, extraState, isUsable, nextDue, quote } from "./extra-panel.policy.js";
import { DELTATV_NETWORK, networkIdOf, networkPaymentReady } from "./network.service.js";
import { panelState } from "./panel.policy.js";

/**
 * Trava de painéis IPTV: cada revenda tem 1 painel. Do segundo em diante é "painel extra", pago por mês à REDE (Admin ou DeltaTV),
 * nunca ao Master acima. Valor e dia de vencimento são de cada rede e uma não herda da outra. Sem valor definido, ninguém
 * adiciona o segundo, e os que já existiam seguem funcionando. Painel pausado não some: só para de renovar e de ser gerenciado
 * por aqui; as TVs dos clientes não mudam.
 */
export const EXTRA_DEFAULTS = Object.freeze({ priceCents: null, dueDay: 10, graceDays: 3 });
const WARN_DAYS = 3;
const select = (sql, replacements = {}, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
const execute = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.RAW });
const keyOf = (owner) => `revenda_extra_panel:${owner ?? "deltatv"}`;
/** A mesma trava usada ao criar, editar ou pagar painel: a contagem não muda no meio. */
export const lockPanels = (partnerId, transaction) => select(`SELECT pg_advisory_xact_lock(hashtext(:k))`, { k: `iptv-panels:${partnerId}` }, transaction);

/** `charging`: tem valor e a rede tem como receber. Sem recebimento configurado, nada é pausado (a revenda não teria como pagar). */
async function rulesOf(owner, transaction) {
  const row = await PlatformSetting.findByPk(keyOf(owner), { transaction });
  const { priceCents, dueDay, graceDays } = { ...EXTRA_DEFAULTS, ...(row?.value ?? {}) };
  const ready = priceCents != null && await networkPaymentReady(networkIdOf(owner));
  return { priceCents, dueDay, graceDays, ready, charging: priceCents != null && ready };
}

/** Situação de cada painel da conta, do mais antigo (incluído) para o mais novo. */
async function accountOf(partnerId, transaction) {
  const [p] = await select(`SELECT id, name, owner_admin_id AS owner, revenda_house AS house, status, panel_plan AS "panelPlan", ends_at AS "endsAt", panel_grace_days AS "panelGraceDays"
    FROM partners WHERE id=:partnerId`, { partnerId }, transaction);
  if (!p) throw notFound("Revenda");
  const rules = await rulesOf(p.owner, transaction);
  const rows = await select(`SELECT id, name, type, extra_paid_until AS until, extra_pending AS pending FROM iptv_panels WHERE partner_id=:partnerId ORDER BY created_at, id`, { partnerId }, transaction);
  const panels = [];
  for (const [index, r] of rows.entries()) {
    // Extra que já existia quando a cobrança começou (ou que veio de outra rede): ganha prazo até o próximo vencimento.
    if (index > 0 && !p.house && rules.charging && !r.pending && !r.until) {
      const until = endOfDay(nextDue(new Date(), rules.dueDay));
      const [set] = await select(`UPDATE iptv_panels SET extra_paid_until=:until WHERE id=:id AND extra_paid_until IS NULL AND NOT extra_pending RETURNING id`, { id: r.id, until }, transaction);
      r.until = until;
      if (set) alertLater(partnerId, { kind: "plan", severity: "important", link: "#/paineis", key: `xp-start:${r.id}`, title: `Painel extra: ${r.name}`,
        message: `Cada revenda tem 1 painel IPTV incluído. O painel extra “${r.name}” passa a custar ${money(rules.priceCents)} por mês. Pague até ${day(until)} para ele continuar renovando os clientes.` });
    }
    const state = extraState({ index, exempt: p.house, charging: rules.charging, pending: r.pending, until: r.until, graceDays: rules.graceDays });
    panels.push({ id: r.id, name: r.name, type: r.type, state, until: ["active", "late", "suspended"].includes(state) ? r.until : null });
  }
  return { partner: p, rules, panels };
}
const quoteOf = (rules, panel, months) => quote({ until: panel?.until ?? null, active: ["active", "late"].includes(panel?.state), dueDay: rules.dueDay, priceCents: rules.priceCents, months });

/** Pode adicionar mais um? Devolve { ok } ou o motivo. */
function gateOf({ partner, rules, panels }) {
  if (!panels.length || partner.house) return { ok: true, extra: false };
  if (rules.priceCents == null) return { ok: false, code: "EXTRA_PANEL_BLOCKED", reason: "Cada revenda pode ter 1 painel IPTV, e a sua rede ainda não liberou a compra de painel extra. Fale com o suporte." };
  if (!rules.ready) return { ok: false, code: "EXTRA_PANEL_BLOCKED", reason: "A sua rede ainda não configurou como receber o painel extra. Fale com o suporte." };
  const waiting = panels.find((p) => p.state === "pending");
  if (waiting) return { ok: false, code: "EXTRA_PANEL_PENDING", reason: `O painel “${waiting.name}” ainda está aguardando pagamento. Pague ou remova ele antes de adicionar outro.` };
  return { ok: true, extra: true };
}
/** Confere a trava antes de criar um painel. Devolve se ele nasce como extra (aguardando pagamento). */
export async function assertCanAdd(partnerId, transaction) {
  const gate = gateOf(await accountOf(partnerId, transaction));
  if (!gate.ok) throw new AppError(409, gate.code, gate.reason);
  return gate.extra;
}
/** Usado antes de renovar, criar cliente ou entrar no painel IPTV. */
export async function assertUsable(partnerId, panelId) {
  const panel = (await accountOf(partnerId)).panels.find((p) => p.id === panelId);
  if (panel && !isUsable(panel.state)) throw new AppError(409, "PANEL_SUSPENDED", panel.state === "pending"
    ? `O painel “${panel.name}” é extra e está aguardando o primeiro pagamento. Pague em Painéis para usar.`
    : `O painel “${panel.name}” está pausado: falta pagar o painel extra. Pague em Painéis para ele voltar.`);
}

/** O que a tela Painéis mostra: a trava e a cobrança de cada painel. */
export async function extraView(partnerId) {
  const account = await accountOf(partnerId);
  const { rules, panels, partner } = account, gate = gateOf(account);
  // Pix na chave: a revenda disse que pagou e a rede ainda não conferiu.
  const claimed = new Map((await select(`SELECT id, panel_id AS panel FROM revenda_pro_orders WHERE partner_id=:partnerId AND kind='panel_extra' AND status='claimed' ORDER BY created_at`, { partnerId })).map((o) => [o.panel, o.id]));
  const price = ({ amountCents, until, days }) => ({ amountCents, until, days });
  return {
    extra: { canAdd: gate.ok, paid: Boolean(gate.extra), reason: gate.reason ?? null, priceCents: rules.charging && !partner.house ? rules.priceCents : null, dueDay: rules.dueDay, graceDays: rules.graceDays,
      first: gate.extra ? price(quoteOf(rules, null, 1)) : null },
    billing: new Map(panels.map((p) => [p.id, { state: p.state, until: p.until, claimedId: claimed.get(p.id) ?? null, next: rules.charging && !["included", "free"].includes(p.state) ? price(quoteOf(rules, p, 1)) : null }])),
  };
}

/** Valor calculado aqui, nunca vindo da tela. */
export async function quoteExtra(partnerId, panelId, months) {
  const { rules, panels } = await accountOf(partnerId);
  const panel = panels.find((p) => p.id === panelId);
  if (!panel) throw new AppError(404, "PANEL_NOT_FOUND", "Painel não encontrado. Atualize a página.");
  if (["included", "free"].includes(panel.state)) throw new AppError(409, "PANEL_NOT_EXTRA", "Este painel não tem custo extra.");
  return { ...quoteOf(rules, panel, months), name: panel.name, unitCents: rules.priceCents };
}

/**
 * Libera os meses pagos. `until` é a data mostrada a quem pagou; se outro pagamento já cobriu esse período, soma depois dele.
 * Painel removido antes de o pagamento cair: vale para outro extra da mesma conta. Sem nenhum, devolve null.
 */
export async function applyExtra(transaction, { partnerId, panelId, months, until = null }) {
  await lockPanels(partnerId, transaction);
  const { rules, panels } = await accountOf(partnerId, transaction);
  const extras = panels.slice(1);
  const need = ["pending", "suspended", "late", "active", "free"];
  const panel = extras.find((p) => p.id === panelId) ?? [...extras].sort((a, b) => need.indexOf(a.state) - need.indexOf(b.state))[0];
  if (!panel) return null;
  const [row] = await select(`SELECT extra_paid_until AS until, extra_pending AS pending FROM iptv_panels WHERE id=:id FOR UPDATE`, { id: panel.id }, transaction);
  const current = row.pending || !row.until ? null : new Date(row.until), promised = until && new Date(until);
  const free = promised && promised > new Date() && !(current && current >= promised);
  const end = free ? promised : quote({ until: current, active: Boolean(current) && current.getTime() + rules.graceDays * 86_400_000 > Date.now(), dueDay: rules.dueDay, priceCents: rules.priceCents ?? 0, months }).until;
  await execute(`UPDATE iptv_panels SET extra_paid_until=:end, extra_pending=false, updated_at=now() WHERE id=:id`, { id: panel.id, end }, transaction);
  return { id: panel.id, name: panel.name, until: end };
}

/* ---------- Lado do Admin / DeltaTV ---------- */
export async function extraSettings(owner) {
  const rules = await rulesOf(owner);
  const accounts = await select(`SELECT p.id FROM partners p JOIN iptv_panels i ON i.partner_id=p.id
    WHERE p.panel_plan IS NOT NULL AND p.status<>'deleted' AND NOT p.revenda_house AND p.owner_admin_id IS NOT DISTINCT FROM CAST(:owner AS uuid) GROUP BY p.id HAVING count(*) > 1`, { owner: owner ?? null });
  const rows = [];
  for (const { id } of accounts) {
    const a = await accountOf(id);
    for (const p of a.panels.slice(1)) rows.push({ id: p.id, name: p.name, state: p.state, until: p.until, partnerId: id, partnerName: a.partner.name });
  }
  const order = ["suspended", "late", "pending", "active", "free"];
  rows.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || new Date(a.until ?? 0) - new Date(b.until ?? 0));
  const count = (...states) => rows.filter((r) => states.includes(r.state)).length;
  return { priceCents: rules.priceCents, dueDay: rules.dueDay, graceDays: rules.graceDays, paymentReady: await networkPaymentReady(networkIdOf(owner)), firstDue: endOfDay(nextDue(new Date(), rules.dueDay)),
    summary: { accounts: accounts.length, extras: rows.length, active: count("active"), late: count("late", "suspended"), pending: count("pending"), monthlyCents: count("active", "late") * (rules.priceCents ?? 0) },
    rows: rows.slice(0, 200) };
}

export async function saveExtra(owner, input, actor) {
  if (input.priceCents != null && !(await networkPaymentReady(networkIdOf(owner)))) throw new AppError(422, "PAYMENT_NOT_CONFIGURED", "Configure primeiro como a sua rede recebe, em “Convite e recebimento”.");
  await sequelize.transaction(async (transaction) => {
    await PlatformSetting.upsert({ key: keyOf(owner), value: input }, { transaction });
    await audit({ actor, action: "revenda.extra_panel.settings", entityType: "revenda_network", entityId: owner ?? DELTATV_NETWORK, metadata: input, transaction });
  });
  return extraSettings(owner); // já dá o prazo aos extras que existiam e avisa essas revendas
}

/** O dono da rede libera meses sem cobrança pelo sistema (recebeu por fora ou deu de cortesia). */
export async function releaseExtra(owner, panelId, months, actor) {
  const [row] = await select(`SELECT i.partner_id AS "partnerId" FROM iptv_panels i JOIN partners p ON p.id=i.partner_id WHERE i.id=:panelId AND p.owner_admin_id IS NOT DISTINCT FROM CAST(:owner AS uuid)`, { panelId, owner: owner ?? null });
  if (!row) throw notFound("Painel");
  const done = await sequelize.transaction(async (transaction) => {
    const r = await applyExtra(transaction, { partnerId: row.partnerId, panelId, months });
    if (!r || r.id !== panelId) throw new AppError(409, "PANEL_NOT_EXTRA", "Este painel não é extra.");
    await audit({ actor, action: "revenda.extra_panel.release", entityType: "iptv_panel", entityId: panelId, metadata: { partnerId: row.partnerId, months, until: r.until }, transaction });
    return r;
  });
  alertLater(row.partnerId, { kind: "plan", severity: "success", link: "#/paineis", title: `Painel extra liberado: ${done.name}`, message: `A sua rede liberou o painel “${done.name}” por ${nMonths(months)}, até ${day(done.until)}.` });
  return extraSettings(owner);
}

/** Avisa quem está para vencer, venceu ou teve o painel pausado. Cada situação avisa uma vez por vencimento. */
export async function remindExtras(now = new Date()) {
  const accounts = await select(`SELECT p.id FROM partners p JOIN iptv_panels i ON i.partner_id=p.id WHERE p.panel_plan IS NOT NULL AND p.status='active' AND NOT p.revenda_house GROUP BY p.id HAVING count(*) > 1`);
  let sent = 0;
  for (const { id } of accounts) {
    const { partner, rules, panels } = await accountOf(id);
    if (!rules.charging || panelState(partner, now) === "disabled") continue;
    for (const p of panels) {
      if (!p.until) continue;
      const due = p.state === "active" && new Date(p.until) - now <= WARN_DAYS * 86_400_000;
      if (!due && !["late", "suspended"].includes(p.state)) continue;
      const off = day(new Date(new Date(p.until).getTime() + rules.graceDays * 86_400_000)), cost = money(quoteOf(rules, p, 1).amountCents);
      const [severity, title, message] = due ? ["important", `Painel extra vence em ${day(p.until)}`, `Pague ${cost} para o painel “${p.name}” continuar renovando os clientes.`]
        : p.state === "late" ? ["warning", `Painel extra venceu: ${p.name}`, `Venceu em ${day(p.until)}. Pague ${cost} até ${off} para ele não ser pausado.`]
          : ["warning", `Painel extra pausado: ${p.name}`, `Ele parou de renovar os clientes sozinho. As TVs não mudam. Pague ${cost} em Painéis para voltar na hora.`];
      alertLater(id, { kind: "plan", severity, link: "#/paineis", key: `xp-${due ? "due" : p.state}:${p.id}:${new Date(p.until).toISOString().slice(0, 10)}`, title, message });
      sent += 1;
    }
  }
  return sent;
}
