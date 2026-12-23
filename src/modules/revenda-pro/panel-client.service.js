/*
 * Cliente novo de verdade (não é teste): cria no painel IPTV, ativa a TV e cadastra a ficha, com o mesmo vencimento nos três.
 * Hoje só o painel Neey Imports tem essa rota. Tudo que pode dar errado sem gastar cadastro é conferido ANTES de chamar o painel.
 * Depois de criado, nenhum erro esconde o usuário e a senha: a revenda precisa deles para terminar à mão, sem criar outra vez.
 */
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { Device } from "../../db/models/index.js";
import { AppError } from "../../shared/errors.js";
import { decryptSecret } from "../../shared/crypto.js";
import { audit } from "../../shared/audit.js";
import { normalizeMac } from "../../shared/mac.js";
import * as clientSvc from "../clients/client.service.js";
import * as reseller from "../devices/reseller-devices.service.js";
import { loadGenerator } from "./trial-generator.service.js";
import { neeyClients, neeyCreate, neeyDelete, neeyEmptyTrash, neeyPackages } from "./panel-neey.js";
import { renewConfigOf } from "./panel-renew.types.js";
import { sleep } from "./panel-renew.util.js";

const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const isoDay = (sec) => new Date(sec * 1000).toLocaleDateString("en-CA", { timeZone: "America/Fortaleza" });
const running = new Set(); // clique duplo não cria dois clientes
const TEST = () => process.env.NODE_ENV === "test";

async function configOf(partnerId, providerId) {
  const cfg = await loadGenerator(partnerId, providerId).then((g) => renewConfigOf(g.cfg), () => null);
  if (cfg?.type !== "neey") throw new AppError(409, "PANEL_CREATE_UNSUPPORTED", "Configure o painel Neey Imports neste DNS, em DNS e códigos → Renovar no painel.");
  return cfg;
}

export const panelPackages = async (partnerId, providerId) => neeyPackages(await configOf(partnerId, providerId));

/** O que precisa estar certo antes de criar no painel ou ativar: DNS ativo, com código, TV conhecida e livre. */
async function readyTv(partnerId, providerId, macInput) {
  const mac = normalizeMac(macInput);
  if (!mac) throw new AppError(400, "INVALID_MAC", "MAC inválido.");
  const cfg = await configOf(partnerId, providerId);
  const [provider] = await q(`SELECT name, status FROM partner_providers WHERE id = :providerId AND partner_id = :partnerId AND deleted_at IS NULL`, { providerId, partnerId });
  if (!provider) throw new AppError(404, "NOT_FOUND", "DNS não encontrado.");
  if (provider.status !== "active") throw new AppError(409, "DNS_INACTIVE", `O DNS “${provider.name}” está desativado.`);
  const [code] = await q(`SELECT code FROM partner_codes WHERE partner_id = :partnerId AND provider_id = :providerId AND deleted_at IS NULL
    AND status = 'active' AND (expires_at IS NULL OR expires_at > now()) ORDER BY created_at DESC LIMIT 1`, { partnerId, providerId });
  if (!code) throw new AppError(409, "CODE_REQUIRED", `Crie o código do DNS “${provider.name}” em “DNS e códigos”.`);
  const device = await Device.findOne({ where: { mac }, attributes: ["id"] });
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "MAC não encontrado. Abra o aplicativo DeltaTV na TV e leia o QR code de novo.");
  const [live] = await q(`SELECT id FROM activations WHERE device_id = :deviceId AND partner_id = :partnerId AND status = 'active' LIMIT 1`, { deviceId: device.id, partnerId });
  if (live) throw new AppError(409, "TV_ALREADY_ACTIVE", "Esta TV já tem acesso ativo com você. Use “Trocar o acesso” se quiser mudar.");
  const partner = await reseller.loadReseller(partnerId);
  reseller.assertReseller(partner);
  return { mac, cfg, provider, code: code.code, device, partner };
}

/** Ativa a TV com o acesso do painel. O servidor pode levar um instante para aceitar uma linha nova. */
async function turnOn({ partner, actor, mac, code }, { username, password }, waits) {
  let tvError = null;
  for (const wait of waits) {
    if (wait) await sleep(wait);
    try { await reseller.configureByMac({ partner, actor, mac, input: { mode: "partner", confirm: true, code, username, password } }); return null; }
    catch (e) { tvError = e instanceof AppError ? e.message : "Não foi possível ativar a TV."; }
  }
  return tvError;
}

export async function createPanelClient(partnerId, { mac: macInput, providerId, name, phone, packageName, connections, months, priceCents }, actor) {
  clientSvc.fieldsFrom({ mac: macInput, name, phone: phone || null, priceCents }, { create: true }); // telefone ou nome inválido: avisa antes de criar no painel
  const { mac, cfg, provider, code, device, partner } = await readyTv(partnerId, providerId, macInput);
  const key = `${partnerId}|${mac}`;
  if (running.has(key)) throw new AppError(409, "PANEL_CREATE_RUNNING", "O cadastro desta TV já está em andamento.");
  running.add(key);
  try {
    const made = await neeyCreate(cfg, { name, phone: phone || "", packageName, connections, months, priceCents, ...(TEST() ? { waits: [0] } : {}) });
    const dueDate = isoDay(made.until);
    await audit({ actor, action: "panel_client.create", entityType: "device", entityId: device.id, metadata: { mac, providerId, username: made.username, months, connections, package: packageName } });

    const tvError = await turnOn({ partner, actor, mac, code }, made, TEST() ? [0, 20] : [1_500, 4_000]);
    let clientError = null;
    try { await clientSvc.upsertClientByMac({ partnerId, actor, input: { name, phone: phone || null, dueDate, priceCents, mac } }); }
    catch (e) { clientError = e instanceof AppError ? e.message : "Não foi possível salvar a ficha."; }
    return { ok: !tvError, mac, provider: provider.name, username: made.username, password: made.password, dueDate, tvError, clientError };
  } finally { running.delete(key); }
}

/* ------------------------------------------------------------------ clientes que já existem no painel */

/** Lista do painel cruzada com as TVs e fichas desta revenda, pelo usuário da lista. Senha e tokens nunca vão ao navegador. */
export async function panelClients(partnerId, providerId) {
  const cfg = await configOf(partnerId, providerId);
  const { clients, trash } = await neeyClients(cfg);
  const rows = await q(`SELECT a.credentials_enc AS enc, trim(a.mac) AS mac, c.name, c.due_date::text AS "dueDate" FROM activations a
    LEFT JOIN reseller_clients c ON c.partner_id = a.partner_id AND c.mac = a.mac
    WHERE a.partner_id = :partnerId AND a.provider_id = :providerId AND a.status = 'active' AND a.credentials_enc IS NOT NULL`, { partnerId, providerId });
  const tvs = new Map();
  for (const r of rows) {
    try { const u = String(JSON.parse(decryptSecret(r.enc)).username); tvs.set(u, [...(tvs.get(u) || []), { mac: r.mac, client: r.name, dueDate: r.dueDate }]); } catch { /* acesso ilegível: conta como sem TV */ }
  }
  const now = Math.floor(Date.now() / 1000);
  const view = ({ password: _p, until, price: _v, ...c }) => ({ ...c, until: until ? isoDay(until) : null, expired: !!until && until <= now, daysToExpire: until ? Math.ceil((until - now) / 86_400) : null });
  return { clients: clients.map((c) => ({ ...view(c), tvs: tvs.get(c.username) || [] })).sort((a, b) => (a.until || "9").localeCompare(b.until || "9")), trash: trash && trash.map(view) };
}

/** Põe numa TV um cliente que já existe no painel. O navegador manda só o id; a senha é lida do painel aqui no servidor. */
export async function activatePanelClient(partnerId, { mac: macInput, providerId, panelClientId }, actor) {
  const { mac, cfg, provider, code, device, partner } = await readyTv(partnerId, providerId, macInput);
  const c = (await neeyClients(cfg)).clients.find((x) => x.id === panelClientId);
  if (!c) throw new AppError(404, "PANEL_CLIENT_NOT_FOUND", "Este cliente não está mais na lista do painel. Atualize a lista.");
  if (c.until && c.until <= Date.now() / 1000) throw new AppError(409, "PANEL_CLIENT_EXPIRED", "Este cliente está vencido no painel. Renove antes de ativar a TV.");
  const tvError = await turnOn({ partner, actor, mac, code }, c, [0]);
  if (tvError) throw new AppError(502, "TV_ACTIVATION_FAILED", `A TV não ativou: ${tvError}`);
  await audit({ actor, action: "panel_client.activate", entityType: "device", entityId: device.id, metadata: { mac, providerId, username: c.username } });
  const dueDate = c.until ? isoDay(c.until) : null;
  const base = { name: c.name.trim().length > 1 ? c.name.trim() : `Cliente ${c.username}`, dueDate, mac, ...(c.price > 0 ? { priceCents: Math.round(c.price * 100) } : {}) };
  let clientError = null;
  try {
    let phone = c.phone || undefined;
    try { clientSvc.fieldsFrom({ mac, name: base.name, phone }, { create: true }); } catch { phone = undefined; } // telefone fora do padrão no painel não impede a ficha
    await clientSvc.upsertClientByMac({ partnerId, actor, input: { ...base, ...(phone ? { phone } : {}) } });
  } catch (e) { clientError = e instanceof AppError ? e.message : "Não foi possível salvar a ficha."; }
  return { ok: true, mac, provider: provider.name, name: base.name, username: c.username, dueDate, clientError };
}

/** Lixeira (dá para voltar por 90 dias) ou exclusão definitiva. Não mexe na TV nem na ficha do DeltaTV. */
export async function deletePanelClient(partnerId, providerId, { panelClientId, username, purge }, actor) {
  const cfg = await configOf(partnerId, providerId);
  const out = await neeyDelete(cfg, { id: panelClientId, username, purge });
  await audit({ actor, action: purge ? "panel_client.purge" : "panel_client.trash", entityType: "partner_provider", entityId: providerId, metadata: { panelClientId, username } });
  return out;
}

/** Esvazia a lixeira do painel. Fica registrado quem foi apagado. */
export async function emptyPanelTrash(partnerId, providerId, { ids }, actor) {
  const cfg = await configOf(partnerId, providerId);
  const { deleted, items } = await neeyEmptyTrash(cfg, ids);
  await audit({ actor, action: "panel_client.empty_trash", entityType: "partner_provider", entityId: providerId, metadata: { deleted, usernames: items.map((x) => x.username).slice(0, 200) } });
  return { ok: true, deleted };
}
