import { Op, UniqueConstraintError } from "sequelize";
import { ResellerClient, Activation, PartnerProvider, Partner } from "../../db/models/index.js";
import { decryptSecret } from "../../shared/crypto.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { normalizeMac } from "../../shared/mac.js";
import { paged } from "../../shared/pagination.js";
import { sql } from "../stock/stock-ledger.js";
import { buildListSql, byMacSql, membersSql, TODAY } from "./client.sql.js";
import { DUE_SOON_DAYS, cleanText, parseDueDate, parsePhone } from "./client.rules.js";
import { broadcastExpiryForClient } from './expiry-notice.service.js';
import { resolveCommercialDeviceId } from "./device-link.service.js";

/**
 * Clientes do revendedor, por MAC. ISOLAMENTO: toda consulta e escrita filtra por partnerId vindo do TOKEN; ficha de outro
 * revendedor => 404. A ficha é só cadastro do revendedor: não altera dispositivo, ativação nem licença.
 * A auditoria registra QUEM mexeu e QUAIS campos, mas não grava telefone/endereço (dado pessoal do cliente final).
 */
// Cadastros legados por MAC sem teto comercial fixo; limites futuros devem vir da política administrativa.
const invalid = (message) => new AppError(422, "VALIDATION_ERROR", message);

/** Linha do SQL da lista -> JSON da API. `device` = TV ativada por este revendedor (null = só cadastrada à mão). */
export function rowView(r) {
  const expires = r.license_expires_at ? new Date(r.license_expires_at) : null;
  return {
    mac: String(r.mac).trim(), clientId: r.client_id ?? null, groupId: r.group_id ?? null, deviceId: r.linked_device_id ?? r.activation_device_id ?? null,
    name: r.name ?? null, phone: r.phone ?? null, address: r.address ?? null, notes: r.notes ?? null,
    priceCents: r.price_cents ?? null, dueDate: r.due_date ?? null, daysLeft: r.days_left == null ? null : Number(r.days_left),
    isTrial: !!r.is_trial, trialEndsAt: r.trial_ends_at ?? null, trialConvertedAt: r.trial_converted_at ?? null, clientSince: r.client_since ?? null,
    device: r.activation_status ? {
      activationId: r.activation_id, status: r.activation_status, activatedAt: r.activated_at,
      licenseStatus: r.license_status ?? null, licenseExpiresAt: expires,
    } : null,
  };
}

export async function listClients({ partnerId, q, filter = "all", page, pageSize, online, removed, windowSeconds }) {
  const query = buildListSql({ partnerId, q, filter, limit: pageSize, offset: (page - 1) * pageSize, online, removed, windowSeconds });
  const [rows, count] = await Promise.all([sql(query.rowsSql, query.replacements), sql(query.countSql, query.replacements)]);
  return paged(rows.map(rowView), Number(count[0]?.total ?? 0), { page, pageSize });
}

/** Aparelhos de cada cliente com vários aparelhos (Map groupId -> linhas, a principal primeiro). */
export async function groupMembers(partnerId, groupIds) {
  const out = new Map();
  if (!groupIds.length) return out;
  const rows = await sql(membersSql(), { p: partnerId, groups: groupIds });
  for (const r of rows.map(rowView)) {
    if (!out.has(r.groupId)) out.set(r.groupId, []);
    out.get(r.groupId).push(r);
  }
  return out;
}

/** TVs e fichas dos MACs informados. */
export const clientsByMac = async (partnerId, macs) => (macs.length ? (await sql(byMacSql(), { p: partnerId, macs })).map(rowView) : []);

/** Cartões do topo: só fichas cadastradas (a receita prevista soma o valor mensal cobrado de cada cliente). */
export async function summary(partnerId) {
  const [r] = await sql(
    `SELECT count(*) FILTER (WHERE NOT is_trial)::int AS clients,
            count(*) FILTER (WHERE due_date < ${TODAY} AND NOT is_trial)::int AS overdue,
            count(*) FILTER (WHERE due_date >= ${TODAY} AND due_date <= ${TODAY} + ${DUE_SOON_DAYS} AND NOT is_trial)::int AS due_soon,
            COALESCE(sum(price_cents) FILTER (WHERE NOT is_trial), 0)::bigint AS monthly_cents,
            count(*) FILTER (WHERE is_trial AND (trial_ends_at IS NULL OR trial_ends_at > now()))::int AS trials_active,
            count(*) FILTER (WHERE is_trial AND trial_ends_at <= now())::int AS trials_ended,
            count(*) FILTER (WHERE trial_converted_at >= date_trunc('month', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo')::int AS converted_month
       FROM reseller_clients WHERE partner_id = :partnerId
        AND (group_id IS NULL OR group_id = id)`, // cliente com vários aparelhos conta uma vez (e o valor dele uma vez)
    { partnerId },
  );
  const [t] = await sql(
    `SELECT count(*)::int AS n FROM trial_generations WHERE partner_id = :partnerId AND status = 'ok' AND NOT is_check
       AND created_at >= date_trunc('month', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'`, { partnerId }).catch(() => [{ n: 0 }]);
  // TVs desta revenda: ativas e quantas estão ligadas agora (vistas nos últimos 90 s)
  const [tv] = await sql(`SELECT count(DISTINCT a.device_id)::int AS tvs,
      count(DISTINCT a.device_id) FILTER (WHERE d.last_seen_at >= now() - interval '90 seconds')::int AS online
    FROM activations a JOIN devices d ON d.id = a.device_id WHERE a.partner_id = :partnerId AND a.status = 'active'`, { partnerId }).catch(() => [{ tvs: 0, online: 0 }]);
  return { tvs: Number(tv?.tvs || 0), online: Number(tv?.online || 0), clients: Number(r.clients), overdue: Number(r.overdue), dueSoon: Number(r.due_soon), dueSoonDays: DUE_SOON_DAYS, monthlyCents: Number(r.monthly_cents),
    trials: { active: Number(r.trials_active), ended: Number(r.trials_ended), month: Number(t?.n || 0), convertedMonth: Number(r.converted_month) } };
}

/** Valida/normaliza os campos enviados. Só devolve as chaves que vieram (PATCH parcial); `create` exige nome e MAC. */
export function fieldsFrom(input, { create }) {
  const out = {};
  if (input.mac !== undefined || create) {
    const mac = normalizeMac(input.mac);
    if (!mac) throw invalid("MAC inválido. Use o formato AA:BB:CC:DD:EE:FF.");
    out.mac = mac;
  }
  if (input.name !== undefined || create) {
    const name = cleanText(input.name);
    if (!name || name.length < 2) throw invalid("Informe o nome do cliente (mínimo 2 letras).");
    if (name.length > 160) throw invalid("Nome muito longo (máximo 160 caracteres).");
    out.name = name;
  }
  const phone = parsePhone(input.phone);
  if (phone.error) throw invalid(phone.error);
  if (phone.value !== undefined) out.phone = phone.value;
  const due = parseDueDate(input.dueDate);
  if (due.error) throw invalid(due.error);
  if (due.value !== undefined) out.dueDate = due.value;
  for (const [key, max, label] of [["address", 300, "Endereço"], ["notes", 500, "Observações"]]) {
    const v = cleanText(input[key]);
    if (v && v.length > max) throw invalid(`${label} muito longo (máximo ${max} caracteres).`);
    if (v !== undefined) out[key] = v;
  }
  if (input.priceCents !== undefined) {
    const p = input.priceCents;
    if (p !== null && (!Number.isInteger(p) || p < 0 || p > 100_000_000)) throw invalid("Valor inválido.");
    out.priceCents = p;
  }
  return out;
}

export const duplicate = () => new AppError(409, "CLIENT_EXISTS", "Já existe um cliente cadastrado com este MAC. Edite o cadastro existente.");

export async function createClient({ partnerId, actor, input }) {
  const fields = fieldsFrom(input, { create: true });
  const panel = await Partner.findByPk(partnerId, { attributes: ["panelPlan", "deviceLimit"] });
  if (panel?.panelPlan === "trial" && (await ResellerClient.count({ where: { partnerId } })) >= panel.deviceLimit)
    throw new AppError(409, "TRIAL_CLIENT_LIMIT", `A revenda em teste permite até ${panel.deviceLimit} clientes. Renove o painel para liberar.`);
  const deviceId = await resolveCommercialDeviceId(partnerId, fields.mac);
  let c;
  try {
    c = await ResellerClient.create({ partnerId, deviceId, ...fields });
  } catch (e) {
    if (e instanceof UniqueConstraintError) throw duplicate();
    throw e;
  }
  await audit({ actor, action: "client.create", entityType: "reseller_client", entityId: c.id, metadata: { mac: fields.mac, partnerId } });
  broadcastExpiryForClient(partnerId, c.mac.trim());
  return { id: c.id };
}

/** Cadastra o cliente do MAC ou atualiza a ficha que já existe (usado ao ativar a TV: um passo só). */
export async function upsertClientByMac({ partnerId, actor, input }) {
  const fields = fieldsFrom(input, { create: true });
  const existing = await ResellerClient.findOne({ where: { partnerId, mac: fields.mac } });
  if (!existing) return createClient({ partnerId, actor, input });
  const { mac: _mac, ...rest } = input;
  return updateClient({ partnerId, id: existing.id, actor, input: rest });
}

export async function updateClient({ partnerId, id, actor, input }) {
  const fields = fieldsFrom(input, { create: false });
  const c = await ResellerClient.findOne({ where: { id, partnerId } }); // ficha de outro revendedor => 404
  if (!c) throw notFound("Cliente");
  const oldMac = c.mac.trim();
  // Mudanças de MAC ou fichas ainda não vinculadas exigem nova validação, sem assumir identidade.
  if (fields.mac !== undefined || !c.deviceId) {
    fields.deviceId = await resolveCommercialDeviceId(partnerId, fields.mac ?? oldMac);
  }
  try {
    await c.update(fields);
  } catch (e) {
    if (e instanceof UniqueConstraintError) throw duplicate(); // trocou o MAC para um que já tem ficha
    throw e;
  }
  await audit({ actor, action: "client.update", entityType: "reseller_client", entityId: id, metadata: { mac: c.mac.trim(), partnerId, fields: Object.keys(fields) } });
  if (fields.dueDate !== undefined || fields.mac !== undefined) {
    broadcastExpiryForClient(partnerId, c.mac.trim());
    if (oldMac !== c.mac.trim()) broadcastExpiryForClient(partnerId, oldMac);
  }
  return { id: c.id };
}

/** Apaga só a ficha. Dispositivo, ativação e licença continuam como estão. */
export async function deleteClient({ partnerId, id, actor }) {
  const c = await ResellerClient.findOne({ where: { id, partnerId } });
  if (!c) throw notFound("Cliente");
  // cliente com vários aparelhos: apaga o cadastro de todos (as TVs continuam ativadas, como "TV sem cadastro")
  const rows = c.groupId ? await ResellerClient.findAll({ where: { partnerId, groupId: c.groupId } }) : [c];
  await ResellerClient.destroy({ where: { partnerId, id: rows.map((r) => r.id) } });
  for (const r of rows) broadcastExpiryForClient(partnerId, r.mac.trim());
  await audit({ actor, action: "client.delete", entityType: "reseller_client", entityId: id, metadata: { mac: c.mac.trim(), devices: rows.length, partnerId } });
}

/**
 * Usuário e senha da lista que o cliente digitou na TV, para o revendedor atender sem depender da plataforma.
 * - Só ativações DESTE revendedor e ainda vivas (partnerId vem do token; de outro revendedor => 404).
 * - Sob demanda, nunca dentro da lista de clientes: cada consulta é auditada (quem, qual TV e quando).
 * - A auditoria NÃO grava usuário nem senha. Resposta com Cache-Control: no-store (ver rota).
 */
export async function credentialsOf({ partnerId, activationId, actor }) {
  const a = await Activation.findOne({
    where: { id: activationId, partnerId, status: { [Op.ne]: "revoked" } },
    include: [{ model: PartnerProvider, attributes: ["name"], required: false }],
  });
  if (!a) throw notFound("Ativação");
  if (!a.credentialsEnc) {
    throw new AppError(404, "NO_CREDENTIALS", "Esta TV não tem usuário e senha de lista guardados (as credenciais foram removidas).");
  }
  let creds;
  try { creds = JSON.parse(decryptSecret(a.credentialsEnc)); } catch {
    throw new AppError(500, "CREDENTIALS_UNREADABLE", "Não foi possível ler as credenciais desta TV.");
  }
  await audit({ actor, action: "client.credentials.view", entityType: "activation", entityId: a.id, metadata: { mac: a.mac } });
  return { mac: a.mac, server: a.PartnerProvider?.name ?? null, username: creds.username ?? "", password: creds.password ?? "" };
}

/** "Virou cliente": tira a etiqueta de teste e define o vencimento (padrão: 1 mês a partir de hoje). */
export async function convertTrial({ partnerId, id, actor, input = {} }) {
  const due = parseDueDate(input.dueDate);
  if (due.error) throw invalid(due.error);
  if (input.priceCents != null && (!Number.isInteger(input.priceCents) || input.priceCents < 0 || input.priceCents > 100_000_000)) throw invalid("Valor inválido.");
  const rows = await sql(`UPDATE reseller_clients SET is_trial = false, trial_converted_at = now(), updated_at = now(),
      due_date = COALESCE(CAST(:due AS date), (${TODAY} + interval '1 month')::date),
      price_cents = COALESCE(:price, price_cents)
    WHERE id = :id AND partner_id = :partnerId AND is_trial RETURNING id, mac, to_char(due_date, 'YYYY-MM-DD') AS due_date`,
  { id, partnerId, due: due.value ?? null, price: input.priceCents ?? null });
  if (!rows.length) throw new AppError(404, "NOT_FOUND", "Cliente em teste não encontrado.");
  await audit({ actor, action: "client.trial.convert", entityType: "reseller_client", entityId: id, metadata: { dueDate: rows[0].due_date } });
  broadcastExpiryForClient(partnerId, String(rows[0].mac).trim());
  return { id, dueDate: rows[0].due_date };
}

/** Marca a ficha (criada/atualizada na geração do teste) como teste grátis, com a hora em que acaba. */
export async function markTrial({ partnerId, mac, endsAt }) {
  await sql(`UPDATE reseller_clients SET is_trial = true, trial_ends_at = :endsAt, trial_converted_at = NULL, trial_notified_at = NULL, updated_at = now()
    WHERE partner_id = :partnerId AND mac = :mac RETURNING id`, { partnerId, mac, endsAt });
}
