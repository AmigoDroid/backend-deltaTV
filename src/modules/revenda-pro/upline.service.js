/** Suporte entre revendas: cada revenda fala com quem a criou (a revenda de cima) pelo chat do painel, WhatsApp ou Telegram.
 *  Os números/usuários NUNCA vão para o navegador da revenda de baixo: ele só recebe o link pronto, na hora do clique.
 */
import { env } from "../../config/env.js";
import { Op, QueryTypes } from "sequelize";
import { sequelize, Partner, AdminUser } from "../../db/models/index.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { hashPassword } from "../../shared/crypto.js";
import { paged } from "../../shared/pagination.js";
import { creditBalanceOf } from "../credits/credit-ledger.js";
import { clearMirrorAuth } from "../mirror/mirror.cache.js";
import { clearContractAccessCache } from "../access/access.service.js";
import { loadPanelAccount } from "./revenda-pro.service.js";
import { panelState, accessEndsAt } from "./panel.policy.js";
import { chatAvailable } from "./tickets.service.js";
import { deletePartnerAsSuper } from "../admin-deletion.service.js";
import { KEEP } from "./cleanup.service.js";

const select = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const TELEGRAM = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;
export const SUSPENDED_BY_MASTER = "Suspensa pela revenda de cima";

export const normalizeWhatsapp = (value) => {
  const digits = String(value || "").replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) return null;
  return digits.length <= 11 ? `55${digits}` : digits; // sem DDI = Brasil
};
export const normalizeTelegram = (value) => {
  const user = String(value || "").trim().replace(/^https?:\/\/(t\.me|telegram\.me)\//i, "").replace(/^@/, "").replace(/[/?#].*$/, "");
  return TELEGRAM.test(user) ? user : null;
};

/** Contatos configurados pela própria revenda (ela vê os seus; quem está abaixo nunca vê). */
export async function getSupportContacts(partnerId) {
  const p = await loadPanelAccount(partnerId);
  return { whatsapp: p.supportWhatsapp || "", telegram: p.supportTelegram || "" };
}
export async function saveSupportContacts(partnerId, { whatsapp, telegram }, actor) {
  const p = await loadPanelAccount(partnerId);
  const w = String(whatsapp || "").trim(), t = String(telegram || "").trim();
  if (w && !normalizeWhatsapp(w)) throw new AppError(422, "WHATSAPP_INVALID", "WhatsApp inválido. Informe com DDD, por exemplo 85 99999-0000.");
  if (t && !normalizeTelegram(t)) throw new AppError(422, "TELEGRAM_INVALID", "Usuário do Telegram inválido. Use de 5 a 32 letras, números ou _ (pode começar com @).");
  await p.update({ supportWhatsapp: w ? normalizeWhatsapp(w) : null, supportTelegram: t ? normalizeTelegram(t) : null });
  await audit({ actor, action: "revenda.support.contacts", entityType: "partner", entityId: p.id, metadata: { whatsapp: Boolean(w), telegram: Boolean(t) } });
  return getSupportContacts(partnerId);
}

async function uplineOf(partnerId) {
  const me = await loadPanelAccount(partnerId);
  if (!me.parentPartnerId) return { me, parent: null };
  const parent = await Partner.findByPk(me.parentPartnerId);
  return { me, parent: parent && parent.status !== "deleted" ? parent : null };
}

/** O que a revenda de baixo pode usar (sem números). */
export async function uplineInfo(partnerId) {
  const { parent } = await uplineOf(partnerId);
  if (!parent) return { hasUpline: false };
  return { hasUpline: true, name: parent.name, channels: { chat: chatAvailable(), whatsapp: Boolean(parent.supportWhatsapp), telegram: Boolean(parent.supportTelegram) } };
}

const intro = (me, parent) => `Olá, ${parent.name}! Sou ${me.name} (${me.contactEmail || "sem e-mail"}), revenda da sua rede no DeltaTV. Meu ID: ${String(me.id).slice(0, 8)}. Preciso de ajuda com: `;

/** Link para abrir a conversa. O WhatsApp já leva o texto; o Telegram não aceita texto pronto, então o painel copia. */
export async function uplineLink(partnerId, channel, actor) {
  const { me, parent } = await uplineOf(partnerId);
  if (!parent) throw new AppError(404, "NO_UPLINE", "Sua conta não tem uma revenda acima.");
  const text = intro(me, parent);
  let url;
  if (channel === "whatsapp") {
    const number = normalizeWhatsapp(parent.supportWhatsapp);
    if (!number) throw new AppError(404, "CHANNEL_OFF", "Esse canal não está configurado.");
    url = `https://wa.me/${number}?text=${encodeURIComponent(text)}`;
  } else {
    const user = normalizeTelegram(parent.supportTelegram);
    if (!user) throw new AppError(404, "CHANNEL_OFF", "Esse canal não está configurado.");
    url = `https://t.me/${user}`;
  }
  await audit({ actor, action: "revenda.support.contact", entityType: "partner", entityId: me.id, metadata: { channel, to: parent.id } });
  return { url, text: channel === "telegram" ? text : null };
}

/** Link único do DeltaChat para a conversa revenda <-> revenda de cima. `viewer` = quem abre. */
async function chatLink({ child, parent, viewer }) {
  if (!chatAvailable()) throw new AppError(503, "CHAT_DISABLED", "O chat ainda não foi configurado. Use o WhatsApp ou o Telegram.");
  let response, data;
  try {
    response = await globalThis.fetch(`${env.deltaChatUrl}/api/integration/support`, {
      method: "POST", signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.deltaChatSecret}` },
      body: JSON.stringify({
        ticket: `upline-${child.id}`, title: `${child.name} ↔ ${parent.name}`.slice(0, 80),
        description: `Conversa da revenda ${child.name} com ${parent.name}.\nE-mail: ${child.contactEmail || "—"}\nTelefone: ${child.contactPhone || "—"}\nID: ${String(child.id).slice(0, 8)}`,
        requester: { id: `partner:${child.id}`, name: child.name }, viewer: { id: `partner:${viewer.id}`, name: viewer.name }, closed: false,
      }),
    });
    data = await response.json();
  } catch { response = null; }
  if (!response?.ok || typeof data?.url !== "string") throw new AppError(502, "CHAT_UNAVAILABLE", "O chat está indisponível agora. Tente novamente em instantes.");
  return { url: data.url };
}
export async function uplineChat(partnerId) {
  const { me, parent } = await uplineOf(partnerId);
  if (!parent) throw new AppError(404, "NO_UPLINE", "Sua conta não tem uma revenda acima.");
  return chatLink({ child: me, parent, viewer: me });
}
/** A revenda de cima abre a conversa com uma revenda DIRETA dela. */
export async function childChat(masterId, childId) {
  const { child, master } = await ownChild(masterId, childId);
  return chatLink({ child, parent: master, viewer: master });
}

// ---------- Controle do master sobre as revendas diretas ----------
async function ownChild(masterId, childId) {
  const master = await loadPanelAccount(masterId);
  const child = await Partner.findByPk(childId);
  if (!child || !child.panelPlan || child.status === "deleted" || child.parentPartnerId !== master.id) throw notFound("Revenda");
  return { master, child };
}
const invalidate = () => { clearMirrorAuth(); clearContractAccessCache(); };
const stateOf = (p) => (p.status !== "active" ? "suspended" : panelState(p));

export async function listResellers(masterId, { page, pageSize, q = "", state = "" }) {
  const term = q.trim();
  const where = { parentPartnerId: masterId, panelPlan: ["trial", "paid"], status: { [Op.ne]: "deleted" } };
  if (term) {
    const like = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
    where[Op.or] = [{ name: { [Op.iLike]: like } }, { contactEmail: { [Op.iLike]: like } }, { contactPhone: { [Op.iLike]: like } }];
  }
  const rows = await Partner.findAll({ where, order: [["endsAt", "ASC"], ["id", "ASC"]], limit: 1000 });
  const filtered = rows.filter((p) => !state || stateOf(p) === state);
  const slice = filtered.slice((page - 1) * pageSize, page * pageSize);
  const ids = slice.map((p) => p.id);
  const usage = ids.length ? await select(`SELECT p.id,
      (SELECT count(*)::int FROM activations a WHERE a.partner_id=p.id AND a.status<>'revoked') AS devices,
      (SELECT count(*)::int FROM reseller_clients c WHERE c.partner_id=p.id) AS clients,
      (SELECT count(*)::int FROM partners x WHERE x.parent_partner_id=p.id AND x.status<>'deleted') AS resellers
    FROM partners p WHERE p.id IN (:ids)`, { ids }) : [];
  const by = new Map(usage.map((u) => [u.id, u]));
  const data = slice.map((p) => ({
    id: p.id, name: p.name, email: p.contactEmail, phone: p.contactPhone, role: p.distributionRole, plan: p.panelPlan,
    state: stateOf(p), endsAt: p.endsAt, accessEndsAt: accessEndsAt(p), suspended: p.status !== "active",
    suspendedReason: p.status === "suspended" ? p.statusReason : null, note: p.notes || "",
    clients: by.get(p.id)?.clients ?? 0, devices: by.get(p.id)?.devices ?? 0, resellers: by.get(p.id)?.resellers ?? 0,
  }));
  return paged(data, filtered.length, { page, pageSize });
}

export async function resellerDetails(masterId, childId) {
  const { child } = await ownChild(masterId, childId);
  const [usage] = await select(`SELECT
      (SELECT count(*)::int FROM activations a WHERE a.partner_id=:id AND a.status<>'revoked') AS devices,
      (SELECT count(*)::int FROM reseller_clients c WHERE c.partner_id=:id) AS clients,
      (SELECT count(*)::int FROM partners x WHERE x.parent_partner_id=:id AND x.status<>'deleted') AS resellers`, { id: child.id });
  return { id: child.id, name: child.name, email: child.contactEmail, phone: child.contactPhone, plan: child.panelPlan, state: stateOf(child),
    endsAt: child.endsAt, createdAt: child.createdAt, credits: await creditBalanceOf(child.id), note: child.notes || "", suspended: child.status !== "active", ...usage };
}

export async function updateReseller(masterId, childId, { name, phone, note }, actor) {
  const { child } = await ownChild(masterId, childId);
  const patch = {};
  if (name !== undefined) patch.name = name;
  if (phone !== undefined) patch.contactPhone = phone || null;
  if (note !== undefined) patch.notes = note || null;
  await child.update(patch);
  await audit({ actor, action: "revenda.child.update", entityType: "partner", entityId: child.id, metadata: { fields: Object.keys(patch) } });
  return resellerDetails(masterId, childId);
}

export async function suspendReseller(masterId, childId, reason, actor) {
  const { child } = await ownChild(masterId, childId);
  if (child.status !== "active") throw new AppError(409, "INVALID_STATE", "Esta revenda já não está ativa.");
  await child.update({ status: "suspended", statusReason: `${SUSPENDED_BY_MASTER}: ${reason}`.slice(0, 500) });
  invalidate();
  await audit({ actor, action: "revenda.child.suspend", entityType: "partner", entityId: child.id, metadata: { reason } });
  return resellerDetails(masterId, childId);
}
export async function reactivateReseller(masterId, childId, actor) {
  const { child } = await ownChild(masterId, childId);
  // Só desfaz o que a própria revenda de cima fez: bloqueios da administração continuam com a administração.
  if (child.status !== "suspended" || !String(child.statusReason || "").startsWith(SUSPENDED_BY_MASTER))
    throw new AppError(409, "NOT_YOURS", "Esta revenda não foi suspensa por você. Fale com o suporte.");
  await child.update({ status: "active", statusReason: null });
  invalidate();
  await audit({ actor, action: "revenda.child.reactivate", entityType: "partner", entityId: child.id });
  return resellerDetails(masterId, childId);
}

export async function resetResellerPassword(masterId, childId, password, actor) {
  const { child } = await ownChild(masterId, childId);
  const users = await AdminUser.findAll({ where: { partnerId: child.id, role: "partner" } });
  if (!users.length) throw notFound("Usuário da revenda");
  const passwordHash = await hashPassword(password);
  // tokenVersion encerra as sessões abertas: a pessoa entra de novo com a senha nova.
  for (const u of users) await u.update({ passwordHash, tokenVersion: (u.tokenVersion || 0) + 1 });
  await audit({ actor, action: "revenda.child.password-reset", entityType: "partner", entityId: child.id });
  return { ok: true };
}

/* ---------- Chat da rede: quem escreveu e ainda não foi lido ---------- */
const unreadCache = new Map(); // viewerId -> { at, data }; o painel consulta a cada ~20 s, o DeltaChat não precisa ser perguntado mais que isso

/** Mensagens não lidas por conversa (`upline-<idDaRevendaDeBaixo>`), lidas do DeltaChat. Sem chat configurado ou fora do ar: vazio. */
async function unreadOf(viewer, childIds) {
  if (!chatAvailable() || !childIds.length) return { available: chatAvailable(), unread: {} };
  const hit = unreadCache.get(viewer.id);
  if (hit && Date.now() - hit.at < 4000 && hit.ids === childIds.length) return hit.data;
  let data;
  try {
    const response = await globalThis.fetch(`${env.deltaChatUrl}/api/integration/support/unread`, {
      method: "POST", signal: AbortSignal.timeout(6000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.deltaChatSecret}` },
      body: JSON.stringify({ viewer: { id: `partner:${viewer.id}`, name: viewer.name }, tickets: childIds.map((id) => `upline-${id}`) }),
    });
    const json = await response.json();
    data = response.ok && json?.unread ? { available: true, unread: json.unread } : { available: false, unread: {} };
  } catch { data = { available: false, unread: {} }; }
  unreadCache.set(viewer.id, { at: Date.now(), data, ids: childIds.length });
  if (unreadCache.size > 2000) unreadCache.delete(unreadCache.keys().next().value);
  return data;
}
const directChildren = (masterId, term = "") => {
  const where = { parentPartnerId: masterId, panelPlan: ["trial", "paid"], status: { [Op.ne]: "deleted" } };
  if (term) where.name = { [Op.iLike]: `%${term.replace(/[\\%_]/g, "\\$&")}%` };
  return Partner.findAll({ where, attributes: ["id", "name", "status"], order: [["name", "ASC"]], limit: 1000 });
};
const asItem = (id, name, u) => ({ id, name, unread: u?.unread ?? 0, preview: u?.preview ?? "", lastAt: u?.lastAt ?? null, from: u?.from ?? null });

/** Lista do "Chat da rede": as revendas diretas, com as que escreveram primeiro. */
export async function networkChat(masterId, { q = "" } = {}) {
  const master = await loadPanelAccount(masterId);
  const kids = await directChildren(masterId, q.trim());
  const all = await directChildren(masterId);
  const { available, unread } = await unreadOf(master, all.map((k) => k.id));
  const data = kids.map((k) => asItem(k.id, k.name, unread[`upline-${k.id}`]))
    .sort((a, b) => (b.unread > 0) - (a.unread > 0) || (b.lastAt ?? 0) - (a.lastAt ?? 0) || a.name.localeCompare(b.name, "pt-BR"));
  return { data, chatAvailable: available, total: all.length, unread: Object.values(unread).reduce((n, u) => n + u.unread, 0) };
}

/** Para a bolinha do menu e o aviso do navegador: não lidas da rede (quem está abaixo) e da revenda de cima. */
export async function chatSummary(partnerId) {
  const me = await loadPanelAccount(partnerId);
  const kids = await directChildren(partnerId);
  const names = new Map(kids.map((k) => [k.id, k.name]));
  const [net, up] = await Promise.all([
    unreadOf(me, kids.map((k) => k.id)),
    me.parentPartnerId ? unreadOf({ id: me.id, name: me.name }, [me.id]) : { unread: {} },
  ]);
  const items = Object.entries(net.unread).filter(([t]) => names.has(t.slice(7)))
    .map(([t, u]) => ({ ...asItem(t.slice(7), names.get(t.slice(7)), u), lastSeq: u.lastSeq }));
  const upItem = up.unread[`upline-${me.id}`];
  return {
    network: { unread: items.reduce((n, i) => n + i.unread, 0), items },
    upline: upItem ? { unread: upItem.unread, preview: upItem.preview, lastAt: upItem.lastAt, lastSeq: upItem.lastSeq } : { unread: 0 },
  };
}

/**
 * Apagar uma revenda EM TESTE da própria rede (as que chegam pelo link de convite e não viram clientes pagantes):
 * a conta sai de operação e os clientes, TVs e aparelhos dela são apagados de verdade (é o que ocupa espaço no
 * servidor). Contas pagas não: essas continuam com o suporte/admin. Confirmação pelo nome da conta.
 */
export async function deleteTrialReseller(masterId, childId, { confirmation }, actor, { cleaning = false } = {}) {
  const { master, child } = await ownChild(masterId, childId);
  if (child.panelPlan !== "trial") throw new AppError(409, "RESELLER_NOT_TRIAL", "Só contas em teste podem ser apagadas aqui. Para contas pagas, fale com o suporte.");
  const out = await deletePartnerAsSuper(child.id, { confirmation, deleteClients: true, deleteDevices: true,
    reason: `Revenda em teste apagada por ${master.name}`.slice(0, 200) }, actor, undefined, { masterId: master.id }, async (partner, transaction) => {
    // Conferido com a conta travada: quem já pagou (ou avisou que pagou) não pode ser apagado antes de o pagamento ser resolvido.
    const [{ paying, keep }] = await sequelize.query(`SELECT EXISTS (SELECT 1 FROM revenda_pro_orders o WHERE o.partner_id=p.id AND o.status IN ('claimed','waiting')) AS paying,
      ${KEEP} AS keep FROM partners p WHERE p.id=:id`, { replacements: { id: partner.id }, type: QueryTypes.SELECT, transaction });
    if (paying || (cleaning && keep)) throw new AppError(409, "RESELLER_PAYING", "Esta revenda tem um pagamento em andamento. Confirme ou recuse em Recebimentos antes de apagar.");
  });
  // Histórico de testes grátis e dados do robô do WhatsApp dela também saem (economia de espaço).
  await select(`WITH a AS (DELETE FROM trial_generations WHERE partner_id = :id RETURNING 1) SELECT count(*)::int AS n FROM a`, { id: child.id }).catch(() => null);
  return { deleted: true, removedClients: out.removedClients, removedActivations: out.removedActivations, removedDevices: out.removedDevices };
}

/** "Limpar testes vencidos": apaga de uma vez as revendas em teste JÁ VENCIDAS da própria rede (sem revendas abaixo). */
export async function deleteExpiredTrials(masterId, actor) {
  const master = await Partner.findByPk(masterId);
  if (!master) throw notFound("Revenda");
  const rows = await select(`SELECT p.id, p.name FROM partners p WHERE p.parent_partner_id = :masterId AND p.panel_plan = 'trial'
      AND p.status <> 'deleted' AND (p.ends_at IS NULL OR p.ends_at < now())
      AND NOT EXISTS (SELECT 1 FROM partners x WHERE x.parent_partner_id = p.id AND x.status <> 'deleted')
    ORDER BY p.ends_at NULLS FIRST LIMIT 200`, { masterId });
  let deleted = 0, clients = 0, devices = 0, kept = 0; const failed = [];
  for (const r of rows) {
    try {
      const out = await deleteTrialReseller(masterId, r.id, { confirmation: r.name }, actor, { cleaning: true });
      deleted++; clients += out.removedClients || 0; devices += out.removedDevices || 0;
    } catch (e) { if (e.code === "RESELLER_PAYING") kept++; failed.push({ name: r.name, message: e.message }); }
  }
  return { deleted, kept, removedClients: clients, removedDevices: devices, failed: failed.slice(0, 10), more: rows.length === 200 };
}
