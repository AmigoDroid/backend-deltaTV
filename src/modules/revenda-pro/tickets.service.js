import crypto from "node:crypto";
import { QueryTypes } from "sequelize";
import { env } from "../../config/env.js";
import { sequelize, Partner, AdminUser } from "../../db/models/index.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { alertLater } from "../notifications/alerts.service.js";
import { paged } from "../../shared/pagination.js";
import { panelState } from "./panel.policy.js";
import { loadPanelAccount } from "./revenda-pro.service.js";

/**
 * Chamados de suporte do Revenda Pro. A revenda abre; quem resolve é o admin da rede dela ou a DeltaTV (nunca a
 * revenda acima, que pode ser justamente o motivo do chamado). A conversa (texto, áudio, fotos) fica no DeltaChat.
 */
const MAX_OPEN = 3;
const select = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
const execute = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.RAW });
const COLUMNS = `t.id, t.number, t.subject, t.description, t.status, t.resolution, t.partner_id AS "partnerId",
  t.created_at AS "createdAt", t.updated_at AS "updatedAt", t.resolved_at AS "resolvedAt"`;
export const chatAvailable = () => Boolean(env.deltaChatSecret);

export async function listOwn(partnerId) {
  const data = await select(`SELECT ${COLUMNS} FROM revenda_pro_tickets t WHERE t.partner_id=:partnerId ORDER BY t.created_at DESC LIMIT 50`, { partnerId });
  return { data, chatAvailable: chatAvailable(), maxOpen: MAX_OPEN };
}

export async function open(partnerId, { subject, description }, actor) {
  const id = crypto.randomUUID();
  await sequelize.transaction(async (transaction) => {
    await loadPanelAccount(partnerId, { transaction, lock: transaction.LOCK.UPDATE }); // serializa o limite
    const [{ n }] = await select(`SELECT count(*)::int AS n FROM revenda_pro_tickets WHERE partner_id=:partnerId AND status<>'resolved'`, { partnerId }, transaction);
    if (n >= MAX_OPEN) throw new AppError(429, "TOO_MANY_TICKETS", `Você já tem ${MAX_OPEN} chamados em aberto. Continue a conversa em um deles.`);
    await execute(`INSERT INTO revenda_pro_tickets(id,partner_id,subject,description) VALUES(:id,:partnerId,:subject,:description)`,
      { id, partnerId, subject, description }, transaction);
    await audit({ actor, action: "revenda.ticket.open", entityType: "revenda_ticket", entityId: id, metadata: { partnerId }, transaction });
  });
  return (await listOwn(partnerId)).data.find((t) => t.id === id);
}

/** `scope` = dono da rede (admin); undefined = DeltaTV, que vê todas. */
const scoped = (scope) => (scope === undefined ? "true" : "p.owner_admin_id=:scope");

export async function listAll(scope, { status, page, pageSize }) {
  const filter = status === "pending" ? "t.status<>'resolved'" : status ? "t.status=:status" : "true";
  const where = `FROM revenda_pro_tickets t JOIN partners p ON p.id=t.partner_id WHERE ${scoped(scope)}`;
  const params = { scope: scope ?? null, status: status ?? null };
  const [rows, [{ total }], [{ pending }]] = await Promise.all([
    select(`SELECT ${COLUMNS}, p.name AS "partnerName", p.contact_email AS "partnerEmail" ${where} AND ${filter}
      ORDER BY (t.status='open') DESC, (t.status='in_progress') DESC, t.created_at DESC LIMIT :limit OFFSET :offset`,
    { ...params, limit: pageSize, offset: (page - 1) * pageSize }),
    select(`SELECT count(*)::int AS total ${where} AND ${filter}`, params),
    select(`SELECT count(*)::int AS pending ${where} AND t.status<>'resolved'`, params),
  ]);
  const result = paged(rows, total, { page, pageSize });
  return { ...result, meta: { ...result.meta, pending, chatAvailable: chatAvailable() } };
}

async function ticketOf(id, scope, transaction) {
  const [ticket] = await select(`SELECT ${COLUMNS}, t.chat_started_at AS "chatStartedAt" FROM revenda_pro_tickets t
    JOIN partners p ON p.id=t.partner_id WHERE t.id=:id AND ${scoped(scope)}`, { id, scope: scope ?? null }, transaction);
  if (!ticket) throw notFound("Chamado");
  return ticket;
}

/** Chamado + a escada acima de quem abriu, para o atendente ver onde a rede quebrou. */
export async function detail(id, scope) {
  const ticket = await ticketOf(id, scope);
  const upline = [];
  const seen = new Set([ticket.partnerId]);
  let partner = await Partner.findByPk(ticket.partnerId);
  const account = view(partner);
  while (partner?.parentPartnerId && !seen.has(partner.parentPartnerId) && upline.length < 50) {
    seen.add(partner.parentPartnerId);
    partner = await Partner.findByPk(partner.parentPartnerId);
    if (partner) upline.push(view(partner));
  }
  const owner = partner?.ownerAdminId ? await AdminUser.findByPk(partner.ownerAdminId, { attributes: ["name"] }) : null;
  return { ...ticket, account, upline, networkName: owner?.name ?? "DeltaTV", chatAvailable: chatAvailable() };
}
const view = (p) => ({ id: p.id, name: p.name, email: p.contactEmail, phone: p.contactPhone, status: p.status,
  state: p.panelPlan ? panelState(p) : null, endsAt: p.endsAt });

export async function update(id, { status, resolution }, actor, scope) {
  await sequelize.transaction(async (transaction) => {
    await ticketOf(id, scope, transaction);
    if (status === "resolved" && !resolution) throw new AppError(422, "RESOLUTION_REQUIRED", "Escreva o que foi resolvido: a revenda vai ler.");
    const done = status === "resolved";
    await execute(`UPDATE revenda_pro_tickets SET status=:status, resolution=COALESCE(:resolution,resolution),
        resolved_by=:by, resolved_at=${done ? "now()" : "NULL"}, updated_at=now() WHERE id=:id`,
    { id, status, resolution: resolution || null, by: done ? actor?.id ?? null : null }, transaction);
    await audit({ actor, action: "revenda.ticket.update", entityType: "revenda_ticket", entityId: id, metadata: { status }, transaction });
  });
  const ticket = await detail(id, scope);
  const n = ticket.number ? `#${ticket.number}` : `"${ticket.subject}"`;
  if (status === "resolved") alertLater(ticket.partnerId, { kind: "ticket", severity: "success", link: "#/suporte",
    title: `Chamado ${n} resolvido`, message: resolution ? `Resposta do suporte: ${resolution}` : `O suporte marcou o chamado "${ticket.subject}" como resolvido.` });
  else if (status === "in_progress") alertLater(ticket.partnerId, { kind: "ticket", severity: "info", link: "#/suporte",
    title: `Chamado ${n} em atendimento`, message: `O suporte começou a atender o chamado "${ticket.subject}". Acompanhe a conversa em Suporte.` });
  else if (status === "open") alertLater(ticket.partnerId, { kind: "ticket", severity: "info", link: "#/suporte",
    title: `Chamado ${n} reaberto`, message: `O chamado "${ticket.subject}" foi reaberto pelo suporte.` });
  // Resolvido trava a conversa para a revenda; reaberto libera. Se o DeltaChat estiver fora, acerta na próxima abertura.
  if (ticket.chatStartedAt && chatAvailable()) await chatLink(ticket, { id: `admin:${actor.id}`, name: actor.name }).catch(() => {});
  return ticket;
}

/** O que o atendente precisa consertar, pela resposta do DeltaChat. */
export function chatProblem(status, error) {
  if (!status) return "O DeltaChat não respondeu. Veja se ele está no ar: pm2 list.";
  if (status === 401 && error === "Não autorizado") return "Chave diferente: atualize o DeltaChat e o backend com os pacotes mais novos e reinicie os dois.";
  if (status === 401 || status === 404) return "O DeltaChat não ligou o suporte: instale o pacote deltachat-suporte e reinicie-o.";
  return `O DeltaChat respondeu com erro ${status}. Veja o log: pm2 logs deltachat.`;
}

/** Cria (se preciso) a conversa do chamado no DeltaChat e devolve um link de acesso de uso único para `viewer`. */
async function chatLink(ticket, viewer, { staff = false } = {}) {
  if (!chatAvailable()) throw new AppError(503, "CHAT_DISABLED", staff
    ? "Chat desligado: falta DELTACHAT_SECRET (32 caracteres ou mais) no .env do backend."
    : "O chat do suporte ainda não foi configurado. A equipe vai entrar em contato.");
  const partner = await Partner.findByPk(ticket.partnerId, { attributes: ["name"] });
  let response, data;
  try {
    response = await globalThis.fetch(`${env.deltaChatUrl}/api/integration/support`, {
      method: "POST", signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.deltaChatSecret}` },
      body: JSON.stringify({
        ticket: ticket.id, title: `Chamado #${ticket.number} · ${partner.name}`.slice(0, 80),
        description: `${ticket.subject}\n\n${ticket.description}`.slice(0, 4000),
        requester: { id: `partner:${ticket.partnerId}`, name: partner.name }, viewer, closed: ticket.status === "resolved",
      }),
    });
    data = await response.json();
  } catch { response = null; }
  if (!response?.ok || typeof data?.url !== "string") {
    console.warn("[revenda-pro] DeltaChat indisponível", response?.status ?? "sem resposta");
    throw new AppError(502, "CHAT_UNAVAILABLE", staff ? chatProblem(response?.status, data?.error)
      : "O chat está indisponível agora. Tente novamente em instantes.");
  }
  await execute(`UPDATE revenda_pro_tickets SET chat_started_at=COALESCE(chat_started_at,now()) WHERE id=:id`, { id: ticket.id });
  return { url: data.url };
}

export async function ownerChat(partnerId, id) {
  const [ticket] = await select(`SELECT ${COLUMNS} FROM revenda_pro_tickets t WHERE t.id=:id AND t.partner_id=:partnerId`, { id, partnerId });
  if (!ticket) throw notFound("Chamado");
  const partner = await Partner.findByPk(partnerId, { attributes: ["name"] });
  return chatLink(ticket, { id: `partner:${partnerId}`, name: partner.name });
}

export async function staffChat(id, scope, user) {
  const ticket = await ticketOf(id, scope);
  const admin = await AdminUser.findByPk(user.id, { attributes: ["name"] });
  return chatLink(ticket, { id: `admin:${user.id}`, name: `Suporte · ${admin?.name ?? "DeltaTV"}` }, { staff: true });
}
