/*
 * Painéis IPTV da revenda: cada um tem nome, tipo e acesso, e reúne os DNS dele. O acesso é digitado uma vez por painel.
 * Endereços, chaves e senhas ficam cifrados e nunca voltam ao navegador.
 */
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { decryptSecret, encryptSecret } from "../../shared/crypto.js";
import { assertPublicUrl } from "../../shared/ssrf.js";
import { capsOf, checkOn, domainsOf, endSession } from "./panel-adapters.js";
import { assertCanAdd, assertUsable, extraView } from "./extra-panel.service.js";
import { featureOn, featureState } from "../features/features.service.js";
import { byDeadpool, byPanelApi, bySigma, siteOf } from "./panel-renew.util.js";
import { panelLabel } from "./panel-api-server.js";
import { mergeRenewConfig, RENEW_TYPES, renewConfigOf, renewTypesView, renewView, sameLink } from "./panel-renew.types.js";

const MAX_PANELS = 50;
const LEGACY = ["renew", "renewUrl", "renewMethod", "renewBody", "renewHeaders"];
const q = (sql, replacements = {}, transaction) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });
const exec = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction });
const open = (enc) => { try { return JSON.parse(decryptSecret(enc)); } catch { return null; } };
const seal = (cfg) => encryptSecret(JSON.stringify(cfg));
const lock = (partnerId, t) => q(`SELECT pg_advisory_xact_lock(hashtext(:k))`, { k: `iptv-panels:${partnerId}` }, t);
const notFound = () => new AppError(404, "PANEL_NOT_FOUND", "Painel não encontrado. Atualize a página.");

const load = async (partnerId, id, t) => {
  const [p] = await q(`SELECT id, name, type, config_enc AS enc FROM iptv_panels WHERE id = :id AND partner_id = :partnerId`, { id, partnerId }, t);
  if (!p) throw notFound();
  return { id: p.id, name: p.name, type: p.type, cfg: open(p.enc) };
};
const dnsOf = (partnerId, panelId, t) => q(`SELECT id, name FROM partner_providers WHERE partner_id = :partnerId AND panel_id = :panelId AND deleted_at IS NULL ORDER BY created_at`, { partnerId, panelId }, t);

/** Painel com o acesso aberto (uso interno do servidor) e os DNS dele. */
export async function panelById(partnerId, panelId) {
  const p = await load(partnerId, panelId);
  await assertUsable(partnerId, panelId); // painel extra sem pagamento não renova nem entra no painel IPTV
  if (!p.cfg) throw new AppError(409, "PANEL_CONFIG_UNREADABLE", `Não consegui ler o acesso do painel “${p.name}”. Edite o painel e digite de novo.`);
  const { feature } = RENEW_TYPES[p.cfg.type] || {}; // jeito de ligar que ainda é novidade: "Desligar" no painel do admin para de usar na hora
  if (feature && (await featureState(feature)) === "off") throw new AppError(409, "PANEL_PAUSED", `A ligação do painel “${p.name}” ${byPanelApi(p.cfg) ? "está pausada pelo DeltaTV. Aguarde a liberação" : "por usuário e senha está pausada pelo DeltaTV. Ligue pelo token ou aguarde"}.`);
  return { ...p, dns: await dnsOf(partnerId, panelId) };
}

/** Painel de um DNS, ou null. Enquanto a configuração antiga (por DNS) não foi levada para um painel, ela continua valendo. */
export async function panelOfDns(partnerId, providerId) {
  const [row] = await q(`SELECT p.panel_id AS "panelId", p.name, g.config_enc AS enc FROM partner_providers p LEFT JOIN trial_generators g ON g.provider_id = p.id AND g.partner_id = p.partner_id
    WHERE p.id = :providerId AND p.partner_id = :partnerId`, { providerId, partnerId });
  if (!row) return null;
  if (row.panelId) return panelById(partnerId, row.panelId);
  const cfg = row.enc ? renewConfigOf(open(row.enc) || {}) : null;
  return cfg ? { id: null, name: RENEW_TYPES[cfg.type]?.label || cfg.type, type: cfg.type, cfg, dns: [{ id: providerId, name: row.name }] } : null;
}

const sameAccess = (a, b) => ["type", "url", "userId", "apiKey", "secret", "method", "message", "body", "panelName", "panelUrl", "headers", "bouquets", "newPackage"].every((k) => String(a[k] ?? "") === String(b[k] ?? ""))
  && JSON.stringify(a.packages || {}) === JSON.stringify(b.packages || {});

/** Leva a configuração antiga, salva por DNS, para painéis: DNS com o mesmo acesso ficam no mesmo painel. Pode rodar de novo sem repetir. */
async function adoptLegacy(partnerId) {
  const pending = `SELECT p.id, g.id AS gid, g.config_enc AS enc FROM partner_providers p JOIN trial_generators g ON g.provider_id = p.id AND g.partner_id = p.partner_id
    WHERE p.partner_id = :partnerId AND p.panel_id IS NULL AND p.deleted_at IS NULL`;
  const has = (rows) => rows.some((r) => renewConfigOf(open(r.enc) || {}));
  if (!has(await q(pending, { partnerId }))) return;
  await sequelize.transaction(async (t) => {
    await lock(partnerId, t);
    const panels = (await q(`SELECT id, name, config_enc AS enc FROM iptv_panels WHERE partner_id = :partnerId`, { partnerId }, t)).map((p) => ({ ...p, cfg: open(p.enc) }));
    for (const r of await q(pending, { partnerId }, t)) {
      const all = open(r.enc); const cfg = all && renewConfigOf(all);
      if (!cfg) continue;
      let panel = panels.find((p) => p.cfg && sameAccess(p.cfg, cfg));
      if (!panel) {
        const label = (RENEW_TYPES[cfg.type]?.label || "Painel").replace(/ \(.*\)$/, "");
        let name = label; for (let n = 2; panels.some((p) => p.name === name); n += 1) name = `${label} ${n}`;
        const [{ id }] = await q(`INSERT INTO iptv_panels (partner_id, name, type, config_enc) VALUES (:partnerId, :name, :type, :enc) RETURNING id`, { partnerId, name, type: cfg.type, enc: seal(cfg) }, t);
        panel = { id, name, cfg }; panels.push(panel);
      }
      await exec(`UPDATE partner_providers SET panel_id = :panelId WHERE id = :id`, { panelId: panel.id, id: r.id }, t);
      for (const k of LEGACY) delete all[k];
      if (all.url) await exec(`UPDATE trial_generators SET config_enc = :enc WHERE id = :gid`, { enc: seal(all), gid: r.gid }, t);
      else await exec(`DELETE FROM trial_generators WHERE id = :gid`, { gid: r.gid }, t); // só guardava a renovação
    }
  });
}

export async function listPanels(partnerId) {
  await adoptLegacy(partnerId);
  const { extra, billing } = await extraView(partnerId);
  const [panels, dns] = await Promise.all([
    q(`SELECT id, name, type, config_enc AS enc FROM iptv_panels WHERE partner_id = :partnerId ORDER BY created_at, name`, { partnerId }),
    q(`SELECT id, name, panel_id AS "panelId" FROM partner_providers WHERE partner_id = :partnerId AND panel_id IS NOT NULL AND deleted_at IS NULL ORDER BY created_at`, { partnerId }),
  ]);
  // Tipo que ainda é novidade só aparece para quem já tem a novidade, ou para quem já tem um painel ligado assim.
  const shown = await Promise.all(Object.entries(renewTypesView()).map(async ([type, t]) => !t.feature || panels.some((p) => p.type === type) || (t.ready !== false && featureOn(t.feature, partnerId))));
  const types = Object.fromEntries(Object.entries(renewTypesView()).filter((_, i) => shown[i]).map(([type, t]) => [type, { ...t, caps: capsOf({ type }) }]));
  return { types, extra, panels: panels.map((p) => {
    const cfg = open(p.enc);
    return { ...(cfg ? renewView({ renew: cfg }) : { configured: false, type: p.type, label: RENEW_TYPES[p.type]?.label || p.type, saved: {}, packages: {}, unreadable: true }),
      id: p.id, name: p.name, billing: billing.get(p.id) ?? null, caps: capsOf(cfg || { type: p.type }), dns: dns.filter((d) => d.panelId === p.id).map(({ id, name }) => ({ id, name })) };
  }) };
}

/** Cria (`id` nulo) ou edita. `providerIds`, quando vem, é a lista completa de DNS do painel: entra quem está nela e sai quem não está. */
export async function savePanel(partnerId, id, { name, config, providerIds }, actor) {
  await adoptLegacy(partnerId);
  if (!id) await assertCanAdd(partnerId); // antes de entrar no painel IPTV; confere de novo com a conta travada
  // Painel por usuário e senha: só guarda se o endereço for compatível e o login entrar. Mudar só o nome ou os DNS não depende disso.
  let check = null;
  const { feature } = RENEW_TYPES[config?.type] || {};
  if (feature && !(await featureOn(feature, partnerId)) && !(id && (await load(partnerId, id)).type === config.type)) throw new AppError(403, "FEATURE_NOT_AVAILABLE", "Este jeito de ligar o painel ainda não está liberado para a sua conta.");
  if (["login", "deadpool", "sigma", "sigma_login", "painel_api"].includes(config?.type)) {
    const old = id ? (await load(partnerId, id)).cfg : null;
    const out = mergeRenewConfig(config, old);
    if (out.error) throw new AppError(422, "RENEW_CONFIG_INVALID", out.error);
    if ((out.cfg.type === "login" || byDeadpool(out.cfg) || bySigma(out.cfg)) && (!old || !sameAccess(old, out.cfg))) { await assertPublicUrl(siteOf(out.cfg).replace(/\{[a-z]+\}/g, "x")); if (["sigma_login", "painel_api"].includes(out.cfg.type)) await endSession(out.cfg); check = await checkOn(out.cfg); }
  }
  const saved = await sequelize.transaction(async (t) => {
    await lock(partnerId, t);
    const old = id ? await load(partnerId, id, t) : null;
    if (!old && !config) throw new AppError(422, "PANEL_CONFIG_REQUIRED", "Escolha o tipo do painel e preencha o acesso.");
    let extra = false;
    if (!old) {
      extra = await assertCanAdd(partnerId, t);
      const [{ n }] = await q(`SELECT count(*)::int AS n FROM iptv_panels WHERE partner_id = :partnerId`, { partnerId }, t);
      if (n >= MAX_PANELS) throw new AppError(409, "PANEL_LIMIT", `Limite de ${MAX_PANELS} painéis atingido.`);
    }
    const current = old ? (await dnsOf(partnerId, id, t)).map((d) => d.id) : [];
    const next = [...new Set(providerIds ?? current)];
    const trials = next.length ? await q(`SELECT p.id, g.panel_type AS "panelType", g.config_enc AS enc FROM partner_providers p LEFT JOIN trial_generators g ON g.provider_id = p.id AND g.partner_id = p.partner_id
      WHERE p.partner_id = :partnerId AND p.deleted_at IS NULL AND p.id IN (:next)`, { partnerId, next }, t) : [];
    if (trials.length !== next.length) throw new AppError(404, "NOT_FOUND", "DNS não encontrado. Atualize a página.");
    const gens = trials.filter((r) => r.enc).map((r) => ({ type: r.panelType, cfg: open(r.enc) || {} }));
    let cfg = old?.cfg || null;
    if (config) {
      const same = gens.find((g) => g.type === config.type) || { cfg: {}, type: "" };
      const out = mergeRenewConfig(config, old?.cfg, same.cfg, same.type);
      if (out.error) throw new AppError(422, "RENEW_CONFIG_INVALID", out.error);
      cfg = out.cfg;
      if (check?.actions !== undefined) cfg.actions = check.actions;
      await assertPublicUrl(siteOf(cfg).replace(/\{[a-z]+\}/g, "x"));
    }
    if (cfg?.type === "chatbot" && gens.some((g) => g.cfg.url && sameLink(cfg.url, g.cfg.url)))
      throw new AppError(422, "RENEW_CONFIG_INVALID", "Este é o link de TESTE de um dos DNS: ele criaria um teste novo em vez de renovar. Use o link de renovação do seu painel.");
    const title = name || old?.name || (byPanelApi(cfg) ? panelLabel(cfg.panelName) : RENEW_TYPES[cfg.type].label);
    let panelId = id;
    if (old) await exec(`UPDATE iptv_panels SET name = :title${config ? ", type = :type, config_enc = :enc" : ""}, updated_at = now() WHERE id = :id`, { id, title, ...(config ? { type: cfg.type, enc: seal(cfg) } : {}) }, t);
    else [{ id: panelId }] = await q(`INSERT INTO iptv_panels (partner_id, name, type, config_enc, extra_pending) VALUES (:partnerId, :title, :type, :enc, :extra) RETURNING id`, { partnerId, title, type: cfg.type, enc: seal(cfg), extra }, t);
    if (providerIds) {
      await exec(`UPDATE partner_providers SET panel_id = NULL WHERE partner_id = :partnerId AND panel_id = :panelId${next.length ? " AND id NOT IN (:next)" : ""}`, { partnerId, panelId, next }, t);
      if (next.length) await exec(`UPDATE partner_providers SET panel_id = :panelId WHERE partner_id = :partnerId AND id IN (:next)`, { partnerId, panelId, next }, t);
    }
    return { panelId, title, type: cfg?.type || old.type, before: old?.cfg && config && !sameAccess(old.cfg, cfg) ? old.cfg : null };
  });
  if (saved.before) await endSession(saved.before);
  await audit({ actor, action: id ? "iptv_panel.update" : "iptv_panel.create", entityType: "iptv_panel", entityId: saved.panelId, metadata: { name: saved.title, type: saved.type, access: !!config, ...(providerIds ? { dns: providerIds.length } : {}) } });
  const panel = (await listPanels(partnerId)).panels.find((p) => p.id === saved.panelId);
  if (check) delete check.actions;
  return check ? { ...panel, check } : panel;
}

/** Põe um DNS num painel, ou tira (`panelId` nulo). */
export async function moveDns(partnerId, providerId, panelId, actor) {
  await adoptLegacy(partnerId);
  const [d] = await q(`SELECT id FROM partner_providers WHERE id = :providerId AND partner_id = :partnerId AND deleted_at IS NULL`, { providerId, partnerId });
  if (!d) throw new AppError(404, "NOT_FOUND", "DNS não encontrado.");
  if (panelId) {
    const ids = (await dnsOf(partnerId, panelId)).map((x) => x.id);
    return savePanel(partnerId, panelId, { providerIds: [...ids, providerId] }, actor);
  }
  await exec(`UPDATE partner_providers SET panel_id = NULL WHERE id = :providerId AND partner_id = :partnerId`, { providerId, partnerId });
  await audit({ actor, action: "iptv_panel.unlink", entityType: "partner_provider", entityId: providerId });
  return { ok: true };
}

/** Remove só o cadastro no DeltaTV: os DNS, as TVs e os clientes do painel IPTV continuam. */
export async function removePanel(partnerId, id, actor) {
  await adoptLegacy(partnerId);
  const cfg = await load(partnerId, id).then((x) => x.cfg, () => null);
  const [paying] = await q(`SELECT 1 FROM revenda_pro_orders WHERE partner_id = :partnerId AND panel_id = :id AND status = 'claimed' LIMIT 1`, { partnerId, id });
  if (paying) throw new AppError(409, "PANEL_PAYMENT_OPEN", "Você avisou que pagou este painel e o pagamento está em conferência. Espere a confirmação para remover.");
  const [p] = await q(`DELETE FROM iptv_panels WHERE id = :id AND partner_id = :partnerId RETURNING name, type`, { id, partnerId });
  if (!p) throw notFound();
  await audit({ actor, action: "iptv_panel.remove", entityType: "iptv_panel", entityId: id, metadata: p });
  if (cfg) await endSession(cfg);
  return { ok: true };
}

/** Confere o acesso sem mudar nada. `fresh`: entra de novo, para provar que o usuário e a senha ainda valem. */
export async function checkPanel(partnerId, id, { fresh = false } = {}) {
  const { cfg } = await panelById(partnerId, id);
  if (fresh) await endSession(cfg);
  const { actions, ...check } = await checkOn(cfg);
  if (actions !== undefined && JSON.stringify(actions) !== JSON.stringify(cfg.actions ?? null)) await sequelize.transaction(async (t) => { // a API passou a fazer mais (ou menos): a tela acompanha
    await lock(partnerId, t); const now = await load(partnerId, id, t);
    if (now.cfg && sameAccess(now.cfg, cfg)) await exec(`UPDATE iptv_panels SET config_enc = :enc WHERE id = :id AND partner_id = :partnerId`, { id, partnerId, enc: seal({ ...now.cfg, actions }) }, t);
  });
  return check;
}

/**
 * DNS que o painel informa, cruzados com os cadastrados na revenda pelo nome do servidor. Com `join`, os que já existem e estão
 * SEM painel entram neste. DNS de outro painel nunca é tirado de lá, e nada é cadastrado aqui: os que faltam voltam com um endereço sugerido.
 */
export async function panelDomains(partnerId, id, { join = false } = {}, actor) {
  const p = await panelById(partnerId, id);
  const domains = await domainsOf(p.cfg);
  const read = () => q(`SELECT p.id, p.name, p.base_url AS "baseUrl", p.panel_id AS "panelId", i.name AS "panelName" FROM partner_providers p LEFT JOIN iptv_panels i ON i.id = p.panel_id
    WHERE p.partner_id = :partnerId AND p.deleted_at IS NULL ORDER BY p.created_at`, { partnerId });
  const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return ""; } };
  const matches = (rows, host) => rows.filter((r) => hostOf(r.baseUrl) === host);
  let rows = await read(); let joined = [];
  if (join) {
    joined = domains.flatMap((d) => matches(rows, d.host)).filter((r) => !r.panelId).map((r) => r.id);
    if (joined.length) { await savePanel(partnerId, id, { providerIds: [...p.dns.map((d) => d.id), ...joined] }, actor); rows = await read(); }
  }
  // Os DNS de um painel costumam ter a mesma porta: copia o endereço de um já cadastrado e troca só o servidor.
  const model = domains.flatMap((d) => matches(rows, d.host))[0]?.baseUrl;
  const suggest = (host) => { if (!model) return `http://${host}`; const u = new URL(model); u.hostname = host; return u.href.replace(/\/+$/, ""); };
  return { joined: joined.length, domains: domains.map((d) => {
    const own = matches(rows, d.host);
    return { ...d, dns: own.map((r) => ({ id: r.id, name: r.name, here: r.panelId === id, panel: r.panelId && r.panelId !== id ? r.panelName : null })), suggested: own.length ? null : d.url || suggest(d.host) };
  }) };
}
