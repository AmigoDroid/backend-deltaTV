/*
 * Cliente novo de verdade (não é teste): cria no painel IPTV, ativa a TV e cadastra a ficha, com o mesmo vencimento nos três.
 * O que cada tipo de painel permite está em panel-adapters.js. Tudo que pode dar errado sem gastar cadastro é conferido ANTES de chamar o painel.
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
import { panelById, panelOfDns } from "./iptv-panel.service.js";
import { accessOn, blockOn, capsOf, clientOn, clientsOf, courtesyOn, createOn, need, packagesOf, removeFrom, resyncOn, updateOn } from "./panel-adapters.js";
import { apply as applyDue } from "./due-sync.service.js";
import { neeyEmptyTrash } from "./panel-neey.js";
import { sleep } from "./panel-renew.util.js";
import { lineExpiry, lineInfo, providerUrl, renewOnPanel } from "./panel-renew.service.js";

const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const isoDay = (sec) => new Date(sec * 1000).toLocaleDateString("en-CA", { timeZone: "America/Fortaleza" });
const running = new Set(); // clique duplo não cria dois clientes
const TEST = () => process.env.NODE_ENV === "test";
const WAITS = () => (TEST() ? [0] : [0, 2_000]);
/** Lê o vencimento de uma linha no servidor, pelo endereço dos DNS do painel. */
const reader = (partnerId, dns) => async (username, password) => {
  for (const d of dns) { const v = await lineExpiry(await providerUrl(partnerId, d.id), username, password); if (v) return v; }
  return null;
};

const configOf = (partnerId, panelId) => panelById(partnerId, panelId);
/** Painel e DNS de um pedido que mexe em TV. O DNS precisa estar neste painel; se o painel tem um só, nem precisa vir. */
async function target(partnerId, { panelId, providerId }) {
  if (!panelId) {
    const p = providerId ? await panelOfDns(partnerId, providerId) : null;
    if (!p) throw new AppError(409, "PANEL_CREATE_UNSUPPORTED", "Este DNS não está em nenhum painel. Coloque ele num em Painéis.");
    return { panel: p, providerId };
  }
  const panel = await configOf(partnerId, panelId);
  const dns = providerId ? panel.dns.find((d) => d.id === providerId) : panel.dns.length === 1 ? panel.dns[0] : null;
  if (!dns) throw new AppError(422, "PANEL_DNS_REQUIRED", panel.dns.length ? "Escolha um DNS deste painel." : "Este painel ainda não tem DNS. Coloque um em Painéis.");
  return { panel, providerId: dns.id };
}

export const panelPackages = async (partnerId, panelId) => packagesOf((await configOf(partnerId, panelId)).cfg);

/** O que precisa estar certo antes de criar no painel ou ativar: DNS ativo, com código, TV conhecida e livre. */
async function readyTv(partnerId, providerId, macInput) {
  const mac = normalizeMac(macInput);
  if (!mac) throw new AppError(400, "INVALID_MAC", "MAC inválido.");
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
  return { mac, provider, code: code.code, device, partner };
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

export async function createPanelClient(partnerId, { mac: macInput, panelId, providerId: dnsId, name, phone, packageName, vodPackage, connections, months, priceCents }, actor) {
  if (!macInput) return createWithoutTv(partnerId, { panelId, providerId: dnsId, name, phone, packageName, vodPackage, connections, months, priceCents }, actor);
  clientSvc.fieldsFrom({ mac: macInput, name, phone: phone || null, priceCents }, { create: true }); // telefone ou nome inválido: avisa antes de criar no painel
  const { panel: { cfg }, providerId } = await target(partnerId, { panelId, providerId: dnsId });
  need(capsOf(cfg).create, "criar clientes");
  const { mac, provider, code, device, partner } = await readyTv(partnerId, providerId, macInput);
  const key = `${partnerId}|${mac}`;
  if (running.has(key)) throw new AppError(409, "PANEL_CREATE_RUNNING", "O cadastro desta TV já está em andamento.");
  running.add(key);
  try {
    const made = await createOn(cfg, { name, phone: phone || "", packageName, vodPackage, connections, months, priceCents }, { verify: reader(partnerId, [{ id: providerId }]), waits: WAITS() });
    const dueDate = isoDay(made.until);
    await audit({ actor, action: "panel_client.create", entityType: "device", entityId: device.id, metadata: { mac, providerId, username: made.username, months, connections, package: packageName } });

    const tvError = await turnOn({ partner, actor, mac, code }, made, TEST() ? [0, 20] : [1_500, 4_000]);
    let clientError = null;
    try { await clientSvc.upsertClientByMac({ partnerId, actor, input: { name, phone: phone || null, dueDate, priceCents, mac } }); }
    catch (e) { clientError = e instanceof AppError ? e.message : "Não foi possível salvar a ficha."; }
    return { ok: !tvError, mac, provider: provider.name, username: made.username, password: made.password, dueDate, tvError, clientError, warning: made.warning || null };
  } finally { running.delete(key); }
}

/** Só no painel IPTV: a TV pode ser ativada depois, na tela "Clientes Painel". */
async function createWithoutTv(partnerId, { panelId, providerId, name, phone, packageName, vodPackage, connections, months, priceCents }, actor) {
  clientSvc.fieldsFrom({ name, phone: phone || null, priceCents }, { create: false });
  const panel = panelId ? await configOf(partnerId, panelId) : (await target(partnerId, { providerId })).panel;
  need(capsOf(panel.cfg).create, "criar clientes");
  const key = `${partnerId}|${panel.id || providerId}|${name.toLowerCase()}`;
  if (running.has(key)) throw new AppError(409, "PANEL_CREATE_RUNNING", "O cadastro deste cliente já está em andamento.");
  running.add(key);
  try {
    const made = await createOn(panel.cfg, { name, phone: phone || "", packageName, vodPackage, connections, months, priceCents }, { verify: reader(partnerId, panel.dns), waits: WAITS() });
    await audit({ actor, action: "panel_client.create", entityType: "iptv_panel", entityId: panel.id, metadata: { username: made.username, months, connections, package: packageName } });
    return { ok: true, mac: null, provider: panel.name, username: made.username, password: made.password, dueDate: isoDay(made.until), tvError: null, clientError: null, warning: made.warning || null };
  } finally { running.delete(key); }
}

/* ------------------------------------------------------------------ clientes que já existem no painel */

/** TVs desta revenda nos DNS do painel (as bloqueadas também), agrupadas pelo usuário da lista, com a ficha de cada uma. */
async function linkedTvs(partnerId, dns, accounts = null) {
  if (!dns.length) return new Map();
  const rows = await q(`SELECT a.credentials_enc AS enc, trim(a.mac) AS mac, a.provider_id AS "providerId", c.id AS "clientId", c.name, c.phone, c.price_cents AS "priceCents", c.due_date::text AS "dueDate" FROM activations a
    LEFT JOIN reseller_clients c ON c.partner_id = a.partner_id AND c.mac = a.mac
    WHERE a.partner_id = :partnerId AND a.provider_id IN (:ids) AND a.status <> 'revoked' AND a.credentials_enc IS NOT NULL ORDER BY a.activated_at`, { partnerId, ids: dns.map((d) => d.id) });
  const tvs = new Map();
  for (const r of rows) {
    try { const c = JSON.parse(decryptSecret(r.enc)); const u = String(c.username); if (accounts && !accounts.has(u)) accounts.set(u, { username: u, password: String(c.password || ""), providerId: r.providerId, name: r.name || "", phone: r.phone || "", priceCents: r.priceCents, dueDate: r.dueDate }); tvs.set(u, [...(tvs.get(u) || []), { mac: r.mac, clientId: r.clientId, client: r.name, dueDate: r.dueDate }]); } catch { /* acesso ilegível: conta como sem TV */ }
  }
  return tvs;
}
/** Leva o vencimento do painel para as fichas do cliente no DeltaTV. Devolve quantas mudaram. Quem tem pagamento pendente não muda (due-sync.service.js). */
async function syncCards(partnerId, dns, username, dueDate, actor) {
  const cards = new Map(((await linkedTvs(partnerId, dns)).get(username) || []).filter((t) => t.clientId && t.dueDate !== dueDate).map((t) => [t.clientId, t]));
  if (!cards.size) return 0;
  return (await applyDue(partnerId, [...cards.values()].map((t) => ({ clientId: t.clientId, de: t.dueDate, para: dueDate })), { lido: true }, actor).catch(() => ({ ok: 0 }))).ok; // a tela mostra a diferença
}

/** Cliente de um painel sem lista própria: a conta de uma TV ativa nos DNS dele. */
async function localAccount(partnerId, dns, username) {
  const accounts = new Map(); await linkedTvs(partnerId, dns, accounts);
  const a = accounts.get(username);
  if (!a) throw new AppError(404, "PANEL_CLIENT_NOT_FOUND", "Nenhuma TV ativa sua usa esse usuário. Atualize a lista.");
  return a;
}
/** Painel sem lista na API: os clientes com TV ativa nos DNS dele, com o vencimento lido no servidor. */
async function localClients(partnerId, dns) {
  const accounts = new Map(); const tvs = await linkedTvs(partnerId, dns, accounts);
  const base = new Map(await Promise.all(dns.map(async (d) => [d.id, await providerUrl(partnerId, d.id)])));
  const all = [...accounts.values()]; const out = []; const down = new Map();
  const deadline = Date.now() + 15_000; // servidor lento não prende a tela: quem faltar aparece com a data da ficha
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < all.length) {
      const a = all[next]; next += 1;
      const skip = Date.now() > deadline || (down.get(a.providerId) || 0) >= 5;
      const i = skip ? null : await lineInfo(base.get(a.providerId), a.username, a.password);
      if (!skip) down.set(a.providerId, i ? 0 : (down.get(a.providerId) || 0) + 1);
      const card = a.dueDate ? Math.floor(Date.parse(`${a.dueDate}T23:59:59-03:00`) / 1000) : null;
      out.push({ id: a.username, username: a.username, name: a.name, phone: a.phone, price: (a.priceCents || 0) / 100, package: "", notes: "", until: i ? i.until : card, unread: !i, screens: i?.screens || 0, online: i?.online || 0, trial: !!i?.trial, blocked: !!i?.blocked });
    }
  }));
  return { clients: out, trash: null, tvs };
}

/** Lista cruzada com as TVs e fichas desta revenda, pelo usuário da lista. Senha e tokens nunca vão ao navegador. */
export async function panelClients(partnerId, panelId) {
  const { cfg, dns } = await configOf(partnerId, panelId);
  const local = capsOf(cfg).source === "local";
  const { clients, trash, caps = capsOf(cfg), tvs: known, account = null, options = null } = local ? await localClients(partnerId, dns) : await clientsOf(cfg);
  const tvs = known || await linkedTvs(partnerId, dns);
  const now = Math.floor(Date.now() / 1000);
  const view = ({ password: _p, until, price, ...c }) => ({ ...c, priceCents: price > 0 ? Math.round(price * 100) : null, until: until ? isoDay(until) : null, expired: !!until && until <= now, daysToExpire: until ? Math.ceil((until - now) / 86_400) : null });
  // Painel que não guarda o nome do cliente: usa o da ficha, ou a observação.
  const named = (c) => ({ ...c, name: c.name || c.tvs.find((t) => t.client)?.client || c.notes?.split("\n")[0].slice(0, 80) || "" });
  return { caps, account, options, clients: clients.map((c) => named({ ...view(c), tvs: tvs.get(c.username) || [] })).sort((a, b) => (a.until || "9").localeCompare(b.until || "9")), trash: trash && trash.map(view) };
}

/** Usuário da lista de cada TV deste painel: Map mac -> usuário. Não consulta o painel IPTV. */
export async function panelTvUsers(partnerId, panelId) {
  const { dns } = await configOf(partnerId, panelId);
  return usersOfDns(partnerId, dns);
}
const usersOfDns = async (partnerId, dns) => new Map([...(await linkedTvs(partnerId, dns))].flatMap(([username, tvs]) => tvs.map((t) => [t.mac, username])));
/** O mesmo, para um painel Sigma: os clientes dele só o navegador lê, mas as TVs são daqui. */
export async function sigmaTvUsers(partnerId, panelId) {
  const [p] = await q(`SELECT id FROM sigma_panels WHERE id = :panelId AND partner_id = :partnerId`, { partnerId, panelId });
  if (!p) throw new AppError(404, "NOT_FOUND", "Painel não encontrado.");
  return usersOfDns(partnerId, await q(`SELECT id FROM partner_providers WHERE partner_id = :partnerId AND sigma_panel_id = :panelId AND panel_id IS NULL AND deleted_at IS NULL`, { partnerId, panelId }));
}

/** Põe numa TV um cliente que já existe no painel. O navegador manda só o id; a senha é lida do painel aqui no servidor. */
export async function activatePanelClient(partnerId, { mac: macInput, panelId, providerId: dnsId, panelClientId }, actor) {
  const { panel: { cfg, dns }, providerId } = await target(partnerId, { panelId, providerId: dnsId });
  const { mac, provider, code, device, partner } = await readyTv(partnerId, providerId, macInput);
  let c;
  if (capsOf(cfg).source === "local") {
    const a = await localAccount(partnerId, dns, panelClientId);
    const i = await lineInfo(await providerUrl(partnerId, a.providerId), a.username, a.password);
    c = { id: a.username, username: a.username, password: a.password, name: a.name, phone: a.phone, price: (a.priceCents || 0) / 100, until: i ? i.until : null };
  } else c = await clientOn(cfg, panelClientId);
  if (!c) throw new AppError(404, "PANEL_CLIENT_NOT_FOUND", "Este cliente não está mais na lista do painel. Atualize a lista.");
  if (c.until && c.until <= Date.now() / 1000) throw new AppError(409, "PANEL_CLIENT_EXPIRED", "Este cliente está vencido no painel. Renove antes de ativar a TV.");
  const tvError = await turnOn({ partner, actor, mac, code }, c, [0]);
  if (tvError) throw new AppError(502, "TV_ACTIVATION_FAILED", `A TV não ativou: ${tvError}`);
  await audit({ actor, action: "panel_client.activate", entityType: "device", entityId: device.id, metadata: { mac, providerId, username: c.username } });
  const dueDate = c.until ? isoDay(c.until) : null;
  const label = (c.name || c.notes?.split("\n")[0] || "").trim().slice(0, 120);
  const base = { name: label.length > 1 ? label : `Cliente ${c.username}`, dueDate, mac, ...(c.price > 0 ? { priceCents: Math.round(c.price * 100) } : {}) };
  let clientError = null;
  try {
    let phone = c.phone || undefined;
    try { clientSvc.fieldsFrom({ mac, name: base.name, phone }, { create: true }); } catch { phone = undefined; } // telefone fora do padrão no painel não impede a ficha
    await clientSvc.upsertClientByMac({ partnerId, actor, input: { ...base, ...(phone ? { phone } : {}) } });
  } catch (e) { clientError = e instanceof AppError ? e.message : "Não foi possível salvar a ficha."; }
  return { ok: true, mac, provider: provider.name, name: base.name, username: c.username, dueDate, clientError };
}

/** Lixeira (dá para voltar por 90 dias) ou exclusão definitiva. Não mexe na TV nem na ficha do DeltaTV. */
export async function deletePanelClient(partnerId, panelId, { panelClientId, username, purge }, actor) {
  const { cfg } = await configOf(partnerId, panelId);
  const out = await removeFrom(cfg, { id: panelClientId, username, purge });
  await audit({ actor, action: purge ? "panel_client.purge" : "panel_client.trash", entityType: "iptv_panel", entityId: panelId, metadata: { panelClientId, username } });
  return out;
}

/** Esvazia a lixeira do painel. Fica registrado quem foi apagado. */
export async function emptyPanelTrash(partnerId, panelId, { ids }, actor) {
  const { cfg } = await configOf(partnerId, panelId);
  need(capsOf(cfg).trash, "esvaziar a lixeira");
  const { deleted, items } = await neeyEmptyTrash(cfg, ids);
  await audit({ actor, action: "panel_client.empty_trash", entityType: "iptv_panel", entityId: panelId, metadata: { deleted, usernames: items.map((x) => x.username).slice(0, 200) } });
  return { ok: true, deleted };
}

/** Edita no painel. Com `syncCard`, a ficha do DeltaTV recebe o mesmo vencimento. */
export async function updatePanelClient(partnerId, panelId, { panelClientId, username, patch, syncCard }, actor) {
  const { cfg, dns } = await configOf(partnerId, panelId);
  if (patch.until && patch.until < isoDay(Date.now() / 1000)) throw new AppError(422, "PANEL_BAD_DATE", "O vencimento não pode ser antes de hoje.");
  const account = capsOf(cfg).source === "local" ? await localAccount(partnerId, dns, username) : null;
  const out = await updateOn(cfg, { id: panelClientId, username, patch, account, verify: reader(partnerId, account ? [{ id: account.providerId }] : dns), waits: WAITS() });
  await audit({ actor, action: "panel_client.update", entityType: "iptv_panel", entityId: panelId, metadata: { username, fields: Object.keys(patch), ...(patch.until ? { until: patch.until } : {}) } });
  return { ok: true, until: out.until ? isoDay(out.until) : null, warning: out.warning || null, cards: syncCard && patch.until && out.until ? await syncCards(partnerId, dns, username, isoDay(out.until), actor) : 0 };
}

/** Renova pelo mesmo caminho do Pix: soma ao que já tem, confere no painel e não repete a chamada. */
export async function renewPanelClient(partnerId, panelId, { username, months, packageId, syncCard }, actor) {
  const panel = await configOf(partnerId, panelId);
  const a = capsOf(panel.cfg).source === "local" ? await localAccount(partnerId, panel.dns, username) : null;
  const r = await renewOnPanel(partnerId, panel, a?.providerId || null, { username, password: a?.password || "", months, packageId, until: null, phone: a?.phone || "", name: a?.name || "" });
  await audit({ actor, action: "panel_client.renew", entityType: "iptv_panel", entityId: panelId, metadata: { username, months, status: r.status } });
  if (r.status !== "renewed") throw new AppError(502, "PANEL_RENEW_FAILED", r.reason);
  return { ok: true, until: r.panelUntil || null, verified: r.verified !== false, cards: syncCard && r.panelUntil ? await syncCards(partnerId, panel.dns, username, r.panelUntil, actor) : 0 };
}

/** Usuário e senha de UM cliente, a pedido da revenda (para mandar a ele). Fica registrado quem viu. */
export async function panelClientAccess(partnerId, panelId, { panelClientId, username }, actor) {
  const { cfg, dns } = await configOf(partnerId, panelId);
  const c = capsOf(cfg).source === "local" ? await localAccount(partnerId, dns, username) : await accessOn(cfg, { id: panelClientId, username });
  await audit({ actor, action: "panel_client.access", entityType: "iptv_panel", entityId: panelId, metadata: { username } });
  return { username: c.username, password: c.password, dns: c.dns || null };
}

/** Bloqueia ou libera o cliente no painel (sem apagar). */
export async function blockPanelClient(partnerId, panelId, { panelClientId, username, on }, actor) {
  const { cfg } = await configOf(partnerId, panelId);
  const out = await blockOn(cfg, { id: panelClientId, username, on });
  await audit({ actor, action: on ? "panel_client.block" : "panel_client.unblock", entityType: "iptv_panel", entityId: panelId, metadata: { panelClientId, username } });
  return out;
}

/** Dias de cortesia no painel. Com `syncCard`, a ficha do DeltaTV recebe o mesmo vencimento. */
export async function courtesyPanelClient(partnerId, panelId, { panelClientId, username, days, syncCard }, actor) {
  const { cfg, dns } = await configOf(partnerId, panelId);
  const out = await courtesyOn(cfg, { id: panelClientId, username, days, waits: WAITS() });
  await audit({ actor, action: "panel_client.courtesy", entityType: "iptv_panel", entityId: panelId, metadata: { username, days } });
  const until = out.until ? isoDay(out.until) : null;
  return { ok: true, until, cards: syncCard && until ? await syncCards(partnerId, dns, username, until, actor) : 0 };
}

/** Manda o cadastro do painel de novo para o servidor IPTV. */
export async function resyncPanelClient(partnerId, panelId, { panelClientId, username }, actor) {
  const { cfg } = await configOf(partnerId, panelId);
  const out = await resyncOn(cfg, { id: panelClientId, username });
  await audit({ actor, action: "panel_client.resync", entityType: "iptv_panel", entityId: panelId, metadata: { username } });
  return out;
}
