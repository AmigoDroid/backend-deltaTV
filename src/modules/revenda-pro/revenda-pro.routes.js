import { resolvePairing } from "../devices/registration.service.js";
import * as tvAccess from "./tv-access.service.js";
import { updateSelf } from "./manage.service.js";
import { decryptSecret } from "../../shared/crypto.js";
import { latestVersions } from "../store/app-update.service.js";
import { Router } from "express";
import { z } from "zod";
import { validate, partialInput } from "../../shared/validate.js";
import { pageQuery } from "../../shared/pagination.js";
import { AppError } from "../../shared/errors.js";
import { actorOf, audit } from "../../shared/audit.js";
import { env } from "../../config/env.js";
import { authenticate, requirePartnerRole, portalPermissionGate } from "../../middleware/authenticate.js";
import { codeCheckLimiter, macWriteLimiter, panelReadLimiter, stockWriteLimiter, pixCreateLimiter, pixReadLimiter, profileSensitiveLimiter, pairingResolveLimiter, bannerLimiter, bannerImageLimiter } from "../../middleware/security.js";
import * as partners from "../partners/partner.service.js";
import { listProviders, createProvider, updateProvider } from "../providers/provider.service.js";
import { codeDeletionPreview, deleteCodeOperational, providerDeletionPreview, deleteProviderOperational } from "../providers/operational-deletion.service.js";
import * as devices from "../devices/device.service.js";
import * as tvLists from "../devices/device-lists-manage.service.js";
import { deleteScopedActivation, bulkScopedActivation } from "../admin-deletion.service.js";
import clientsRoutes from "../clients/client.routes.js";
import * as clientSvc from "../clients/client.service.js";
import * as clientGroups from "../clients/client-group.service.js";
import { FILTERS } from "../clients/client.rules.js";
import { countOnlineForPartner, presenceOf, flushPresence } from "../devices/presence.js";
import { liveForDevice } from "../../realtime/live-snapshot.js";
import { panelDashboard } from "../portal/panel-dashboard.service.js";
import { partnerNotificationRoutes } from "../notifications/notification.routes.js";
import { partnerHelpRoutes } from "../help/help.routes.js";
import { listLedger } from "../credits/credit.service.js";
import * as network from "./network.service.js";
import { saveSelling } from "./credit-price.service.js";
import { paymentBody } from "./network.routes.js";
import * as receiving from "./receiving.service.js";
import { listDownloads } from "../downloads/download.service.js";
import { panelState, canBuyCredits, isHouse } from "./panel.policy.js";
import * as svc from "./revenda-pro.service.js";
import * as appRenew from "../whatsapp/app-renew.service.js";
import * as tickets from "./tickets.service.js";
import * as invites from "./invite.service.js";
import * as brand from "./brand.service.js";
import { themePanel } from "../app-theme/theme.routes.js";
import * as reseller from "../devices/reseller-devices.service.js";
import * as upline from "./upline.service.js";
import { broadcastRouter } from "../broadcast/broadcast.routes.js";
import { queueRemoteCommand, remoteControlOverview } from "../../realtime/remote-control.service.js";
import { overview as dnsOverview } from "../provider-monitor/monitor.service.js";
import { providerQuality, recentQualityAlerts } from "../provider-monitor/quality.service.js";
import { dnsHealthDetail, dnsHealthExtras } from "./dns-health.service.js";
import { migrateTvs, migrationTvs, previewMigration } from "./dns-migrate.service.js";
import * as panelRenew from "./panel-renew.service.js";
import { featuresOf } from "../features/features.service.js";
import { quoteExtra } from "./extra-panel.service.js";
import * as banner from "./banner.service.js";
import { fonemas } from "./banner-fala.js";
import * as voz from "./banner-voz.js";
import { textoDaNarracao } from "./narracao-ia.js";
import * as dueSync from "./due-sync.service.js";
import * as iptvPanels from "./iptv-panel.service.js";
import { requireFeature } from "../features/features.service.js";
import { runIntegrationStep, STEPS } from "./integration-test.service.js";
import { sigmaPrograma, sigmaTela } from "./sigma-navegador.routes.js";
import { integracaoWorker, integracaoTela } from "./integracao-sigma.routes.js";
import * as panelClient from "./panel-client.service.js";
import * as trialGen from "./trial-generator.service.js";
import { whatsappPanel } from "../whatsapp/whatsapp.routes.js";
import { PartnerProvider, ProviderHealthEvent, Device } from "../../db/models/index.js";
import { sequelize } from "../../db/sequelize.js";
import { QueryTypes } from "sequelize";

/**
 * Painel de Revenda (/api/v1/revenda-pro). O ID da conta vem SEMPRE do token. Sem os recursos avançados do painel do
 * parceiro: um DNS por código, sem pool/failover, sem DNS de emergência e sem white-label. Tem controle remoto básico da TV (catálogo, cache, mensagem, apagar lista) e saúde dos servidores (somente leitura).
 */
const router = Router();
router.use("/panels/navegador/programa", sigmaPrograma); // programa no computador da revenda: tem chave própria, não usa o login do painel
router.use("/panels/integracao-sigma/worker", integracaoWorker); // worker residencial: chave própria, antes do login do painel
router.use(authenticate, requirePartnerRole, portalPermissionGate);
router.use(async (req, _res, next) => {
  req.panel = await svc.loadPanelAccount(req.user.partnerId);
  // Painel desativado: só consulta a própria situação, compra créditos, renova a si mesmo e fala com o suporte e com a revenda de cima.
  if (panelState(req.panel) === "disabled" && !/^\/(me|credits|renew|notifications|tickets|support\/upline|support\/chat-summary)(\/|$)/.test(req.path))
    throw new AppError(403, "PANEL_DISABLED", "Painel desativado por falta de renovação. Renove para todos os clientes voltarem.");
  next();
});

const id = z.object({ id: z.string().uuid() });
const months = z.number().int().min(1).max(36);
const scope = (req) => ({ partnerId: req.user.partnerId });
const noStore = (res) => res.set("Cache-Control", "no-store");
const noImpersonation = (req, _res, next) => {
  if (req.impersonator) throw new AppError(403, "NO_IMPERSONATION", "Operação de crédito não é permitida por impersonação.");
  next();
};

const meOf = async (req) => {
  const [u] = await sequelize.query(`SELECT email FROM admin_users WHERE id = :id`, { replacements: { id: req.user.id }, type: QueryTypes.SELECT });
  return { ...(await svc.overview(req.user.partnerId)), loginEmail: u?.email ?? null, ...(await featuresOf(req.user.partnerId)) };
};
router.get("/me", async (req, res) => noStore(res).json(await meOf(req)));
router.patch("/me", profileSensitiveLimiter, noImpersonation, validate({ body: z.object({
  name: z.string().trim().min(2).max(160).optional(),
  phone: z.string().trim().max(40).optional(),
  email: z.string().trim().email().max(200).optional(),
  currentPassword: z.string().max(128).optional(),
}).strict() }), async (req, res) => {
  await updateSelf(req.user.partnerId, req.user.id, req.valid.body, actorOf(req));
  noStore(res).json(await meOf(req));
});
// Aplicativos DeltaTV publicados no admin (mesmo catálogo dos outros painéis), só leitura.
router.get("/app-downloads", validate({ query: z.object({ ...pageQuery, q: z.string().trim().max(60).optional() }) }), async (req, res) =>
  noStore(res).json(await listDownloads(req.valid.query)));
router.get("/dashboard", async (req, res) => noStore(res).json(await panelDashboard(req.user.partnerId)));
router.use("/notifications", partnerNotificationRoutes);
router.use("/help", partnerHelpRoutes);

/* ---------- Chamados de suporte (vão para o admin da rede e para a DeltaTV, nunca para quem está acima) ---------- */
router.get("/tickets", async (req, res) => noStore(res).json(await tickets.listOwn(req.user.partnerId)));
router.post("/tickets", stockWriteLimiter, noImpersonation, validate({ body: z.object({
  subject: z.string().trim().min(3).max(120), description: z.string().trim().min(10).max(4000) }).strict() }),
  async (req, res) => noStore(res).status(201).json(await tickets.open(req.user.partnerId, req.valid.body, actorOf(req))));
router.post("/tickets/:id/chat", stockWriteLimiter, noImpersonation, validate({ params: z.object({ id: z.string().uuid() }) }),
  async (req, res) => noStore(res).json(await tickets.ownerChat(req.user.partnerId, req.valid.params.id)));
/** Completa as linhas da lista com o aparelho: tipo, versão do app, online, assistindo, DNS, código e usuário IPTV. */
async function enrichTvs(partnerId, list) {
  if (!list.length) return;
  const req = { user: { partnerId } };
  const ids = [...new Set(list.map((r) => r.deviceId).filter(Boolean))];
  const rows = ids.length ? await Device.findAll({ where: { id: ids }, attributes: ["id", "platform", "lastSeenAt", "appVersion"] }) : [];
  const by = new Map(rows.map((d) => [d.id, d]));
  // Detalhes da lista de cada TV: servidor (DNS), código e o usuário no painel IPTV (a senha nunca sai daqui).
  const actIds = [...new Set(list.map((r) => r.device?.activationId).filter(Boolean))];
  const acts = actIds.length ? await sequelize.query(`SELECT a.id, pr.name AS provider, pc.code, a.credentials_enc AS cred, a.playlist_name AS "playlistName"
      FROM activations a LEFT JOIN partner_providers pr ON pr.id = a.provider_id LEFT JOIN partner_codes pc ON pc.id = a.partner_code_id
      WHERE a.id IN (:ids) AND a.partner_id = :p`, { replacements: { ids: actIds, p: req.user.partnerId }, type: QueryTypes.SELECT }) : [];
  const listOf = new Map(acts.map((a) => {
    let username = null;
    try { username = a.cred ? JSON.parse(decryptSecret(a.cred)).username || null : null; } catch { username = null; }
    return [String(a.id), { provider: a.provider || null, code: a.code || null, username, playlistName: a.playlistName || null }];
  }));
  for (const r of list) {
    if (!r.device) continue;
    const d = by.get(r.deviceId);
    const live = r.device.activationId ? liveForDevice(r.device.activationId) : null;
    Object.assign(r.device, { ...(listOf.get(String(r.device.activationId)) || {}), id: r.device.activationId, platform: d?.platform ?? null, appVersion: d?.appVersion ?? null, lastSeenAt: d ? presenceOf(d.id, d.lastSeenAt).lastSeenAt : null, online: d ? Boolean(presenceOf(d.id, d.lastSeenAt).online) : false, playing: live?.playback?.title ?? null });
  }
  // Cadastro sem lista ativa (lista apagada / TV nova): a TV ligada no app ainda aparece online pelo MAC,
  // para a revenda saber que pode mandar a lista agora.
  const bare = list.filter((r) => !r.device || r.device.status !== "active").map((r) => String(r.mac || "").trim().toUpperCase()).filter(Boolean);
  if (bare.length) {
    const devs = await Device.findAll({ where: { mac: [...new Set(bare)] }, attributes: ["id", "mac", "platform", "lastSeenAt", "appVersion"] });
    const byMac = new Map(devs.map((d) => [d.mac, d]));
    for (const r of list) {
      if (r.device && r.device.status === "active") continue;
      const d = byMac.get(String(r.mac || "").trim().toUpperCase());
      if (!d) continue;
      const pr = presenceOf(d.id, d.lastSeenAt);
      r.tv = { online: Boolean(pr.online), lastSeenAt: pr.lastSeenAt, platform: d.platform, appVersion: d.appVersion || null };
    }
  }
}

/** Completa as linhas e, no cliente com vários aparelhos, põe todos eles (cada um com online, app, DNS e usuário) em `devices`. */
async function fillTvs(partnerId, list) {
  await enrichTvs(partnerId, list);
  const groupIds = [...new Set(list.map((r) => r.groupId).filter(Boolean))];
  if (!groupIds.length) return;
  const members = await clientSvc.groupMembers(partnerId, groupIds);
  await enrichTvs(partnerId, [...members.values()].flat());
  for (const r of list) {
    const all = r.groupId ? members.get(r.groupId) : null;
    if (all && all.length > 1) r.devices = all.map((m) => ({ clientId: m.clientId, mac: m.mac, deviceId: m.deviceId, device: m.device, tv: m.tv ?? null }));
  }
}

/* Lista única de clientes e TVs: o cadastro do cliente e o aparelho (online, assistindo, tipo) na mesma linha. */
router.get("/clients", validate({ query: z.object({ ...pageQuery, q: z.string().max(60).optional(), filter: z.enum(FILTERS).optional(),
  online: z.enum(["true", "false"]).optional(), showRemoved: z.enum(["true", "false"]).transform((v) => v === "true").optional() }) }),
async (req, res) => {
  reseller.assertReseller(await reseller.loadReseller(req.user.partnerId));
  const { showRemoved, ...query } = req.valid.query;
  if (query.online) await flushPresence();
  const out = await clientSvc.listClients({ partnerId: req.user.partnerId, ...query, removed: !!showRemoved, windowSeconds: env.presenceWindowSeconds });
  await fillTvs(req.user.partnerId, out.data);
  // Versão mais nova de cada app na Loja: o painel marca as TVs com o app desatualizado.
  noStore(res).json({ ...out, latestVersions: await latestVersions().catch(() => ({})) });
});
/* Gerador de banner (banner.service.js): só leitura. O desenho é feito no navegador. */
const bannerType = z.enum(["movie", "tv"]); const bannerPage = z.coerce.number().int().min(1).max(20).default(1);
const bannerOn = requireFeature(banner.FEATURE);
router.get("/banners/catalog", bannerLimiter, bannerOn, validate({ query: z.object({ type: bannerType, list: z.enum(banner.LIST_KEYS), page: bannerPage }) }), async (req, res) => noStore(res).json(await banner.catalog(req.valid.query)));
router.get("/banners/search", bannerLimiter, bannerOn, validate({ query: z.object({ type: bannerType, q: z.string().trim().min(2).max(100), page: bannerPage }) }), async (req, res) => noStore(res).json(await banner.search(req.valid.query)));
router.get("/banners/title/:type/:id", bannerLimiter, bannerOn, validate({ params: z.object({ type: bannerType, id: z.coerce.number().int().min(1).max(999_999_999) }) }), async (req, res) => noStore(res).json(await banner.title(req.valid.params)));
// O vídeo é feito no aparelho da revenda; antes de começar, a tela avisa aqui. Fica no registro de auditoria quem gerou, quando e o quê.
// É neste ponto que entra o limite por dia, quando houver: basta recusar com 429 e a tela mostra a mensagem.
router.post("/banners/video", bannerLimiter, requireFeature("gerador-video"), validate({ body: z.object({ titulo: z.string().trim().min(1).max(160), estilo: z.string().regex(/^[a-z]{3,20}$/), formato: z.enum(["feed", "stories", "quadrado", "horizontal"]) }).strict() }), async (req, res) => {
  await audit({ actor: actorOf(req), action: "revenda.video.generate", entityType: "partner", entityId: req.user.partnerId, metadata: req.valid.body }); noStore(res).status(201).json({ ok: true });
});
// Narração do vídeo: devolve só a pronúncia. A voz é criada no aparelho da revenda.
router.post("/banners/fala", bannerLimiter, requireFeature("gerador-video"), validate({ body: z.object({ textos: z.array(z.object({ texto: z.string().trim().min(1).max(400), ingles: z.boolean().default(false) }).strict()).min(1).max(16) }).strict() }), async (req, res) => noStore(res).json({ fonemas: await fonemas(req.valid.body.textos) }));
// Texto escrito pela IA a partir da Wikipédia. Lista vazia = o site usa o texto montado por regras.
router.post("/banners/texto", bannerLimiter, requireFeature("gerador-video"), validate({ body: z.object({ type: bannerType, id: z.number().int().min(1).max(999_999_999) }).strict() }), async (req, res) => noStore(res).json(await textoDaNarracao(req.valid.body)));
// Vozes naturais (opcionais: aparecem só se foram instaladas neste servidor)
router.get("/banners/vozes", bannerLimiter, requireFeature("gerador-video"), (_req, res) => noStore(res).json({ vozes: voz.vozes(), taxa: voz.TAXA }));
router.post("/banners/voz", bannerLimiter, requireFeature("gerador-video"), validate({ body: z.object({ voz: z.enum(voz.IDS), velocidade: z.number().min(0.85).max(1.3).default(1), partes: z.array(z.object({ texto: z.string().trim().min(1).max(420), ingles: z.boolean().default(false) }).strict()).min(1).max(3) }).strict() }), async (req, res) => noStore(res).type("application/octet-stream").send(await voz.gerarVoz(req.valid.body)));
router.get("/banners/image/:size/:name", bannerImageLimiter, bannerOn, validate({ params: z.object({ size: z.enum(["w342", "w500", "w780", "w1280"]), name: z.string().regex(/^[A-Za-z0-9_-]{6,60}\.(jpg|png)$/) }) }), async (req, res) => {
  const img = await banner.image(req.valid.params); res.set({ "Content-Type": img.type, "Cache-Control": "private, max-age=86400" }); res.send(img.body);
});
/* Vencimento da ficha x vencimento no painel IPTV (due-sync.service.js). `apply` também atende as telas de clientes do painel, com ou sem a novidade. */
const ymd = z.string().regex(/^20\d\d-\d\d-\d\d$/).refine((s) => new Date(`${s}T00:00:00Z`).toJSON()?.slice(0, 10) === s, "Data inválida.");
router.get("/due-sync", requireFeature(dueSync.FEATURE), async (req, res) => noStore(res).json(await dueSync.overview(req.user.partnerId)));
router.post("/due-sync/check", macWriteLimiter, noImpersonation, requireFeature(dueSync.FEATURE), async (req, res) => noStore(res).status(202).json(dueSync.startCheck(req.user.partnerId)));
router.post("/due-sync/apply", macWriteLimiter, noImpersonation, validate({ body: z.object({ lido: z.boolean().default(false), confirm: z.literal(true),
  itens: z.array(z.object({ clientId: z.string().uuid(), de: ymd.nullable(), para: ymd.nullable() }).strict()).min(1).max(50) }).strict().refine((b) => b.lido || b.itens.every((i) => i.para), "Data do painel ausente.") }),
async (req, res) => noStore(res).json(await dueSync.apply(req.user.partnerId, req.valid.body.itens, { lido: req.valid.body.lido }, actorOf(req))));
router.post("/due-sync/ignore", macWriteLimiter, noImpersonation, requireFeature(dueSync.FEATURE), validate({ body: z.object({ clientId: z.string().uuid(), on: z.boolean() }).strict() }), async (req, res) =>
  noStore(res).json(await dueSync.ignore(req.user.partnerId, req.valid.body.clientId, req.valid.body.on)));
/* "Cobrar na TV": a revenda escolhe o plano e a TV do cliente abre a tela com o QR (renovação pelo app ligada na rede). */
const chargeParams = z.object({ id: z.string().uuid() });
const chargeIdParams = z.object({ id: z.string().uuid(), chargeId: z.string().uuid() });
router.get("/clients/:id/app-charge", validate({ params: chargeParams }),
  async (req, res) => noStore(res).json(await appRenew.panelChargeOptions(req.user.partnerId, req.valid.params.id)));
router.post("/clients/:id/app-charge", pixCreateLimiter, noImpersonation,
  // Plano da lista ({ option }) ou valor digitado pela revenda ({ custom: { months, amountCents } }): R$ 1,00 a R$ 5.000,00, 1 a 24 meses.
  validate({ params: chargeParams, body: z.union([
    // confirmNoDue: a revenda respondeu "sim" para cobrar um cliente sem vencimento (conta de hoje + 30 dias por mês).
    z.object({ option: z.number().int().min(0).max(20), confirmNoDue: z.boolean().optional() }).strict(),
    z.object({ confirmNoDue: z.boolean().optional(), custom: z.object({ months: z.number().int().min(1).max(24), amountCents: z.number().int().min(100).max(500_000) }).strict() }).strict(),
  ]) }),
  async (req, res) => noStore(res).status(201).json(await appRenew.panelCharge(req.user.partnerId, req.valid.params.id, req.valid.body.option ?? 0,
    actorOf(req), req.valid.body.custom ?? null, req.valid.body.confirmNoDue === true)));
router.get("/clients/:id/app-charge/:chargeId", pixReadLimiter, validate({ params: chargeIdParams }),
  async (req, res) => noStore(res).json(await appRenew.panelChargeStatus(req.user.partnerId, req.valid.params.id, req.valid.params.chargeId)));
router.delete("/clients/:id/app-charge/:chargeId", noImpersonation, validate({ params: chargeIdParams }),
  async (req, res) => noStore(res).json(await appRenew.panelChargeCancel(req.user.partnerId, req.valid.params.id, req.valid.params.chargeId, actorOf(req))));
router.use("/clients", clientsRoutes);

/* ---------- Rede de revendas e créditos ---------- */
export const newAccountBody = z.object({
  name: z.string().trim().min(2).max(160),
  email: z.string().trim().email().max(200),
  password: z.string().min(8).max(128),
  phone: z.string().trim().min(8).max(40).optional(),
  months: z.number().int().min(0).max(36).default(0), // 0 = teste grátis
}).strict();
router.get("/resellers", validate({ query: z.object({ ...pageQuery, q: z.string().trim().max(80).optional(),
  state: z.enum(["trial", "active", "grace", "disabled", "suspended"]).optional() }) }), async (req, res) =>
  noStore(res).json(await upline.listResellers(req.user.partnerId, req.valid.query)));
/* ---------- Controle do master sobre as revendas diretas ---------- */
router.get("/resellers/:id", validate({ params: id }), async (req, res) => noStore(res).json(await upline.resellerDetails(req.user.partnerId, req.valid.params.id)));
router.patch("/resellers/:id", stockWriteLimiter, noImpersonation, validate({ params: id, body: z.object({
  name: z.string().trim().min(2).max(160).optional(), phone: z.string().trim().max(40).optional(), note: z.string().trim().max(1000).optional() }).strict() }),
  async (req, res) => noStore(res).json(await upline.updateReseller(req.user.partnerId, req.valid.params.id, req.valid.body, actorOf(req))));
router.post("/resellers/:id/suspend", stockWriteLimiter, noImpersonation, validate({ params: id, body: z.object({ reason: z.string().trim().min(3).max(300) }).strict() }),
  async (req, res) => noStore(res).json(await upline.suspendReseller(req.user.partnerId, req.valid.params.id, req.valid.body.reason, actorOf(req))));
// Limpar de uma vez as revendas em teste já vencidas (confirmação explícita no corpo).
router.post("/resellers/delete-expired-trials", stockWriteLimiter, noImpersonation, validate({ body: z.object({ confirm: z.literal("APAGAR") }).strict() }),
  async (req, res) => noStore(res).json(await upline.deleteExpiredTrials(req.user.partnerId, actorOf(req))));
// Apagar revenda EM TESTE da própria rede (link de convite): confirma digitando o nome da conta.
router.post("/resellers/:id/delete", stockWriteLimiter, noImpersonation, validate({ params: id, body: z.object({
  confirmation: z.string().trim().min(1).max(160) }).strict() }),
async (req, res) => noStore(res).json(await upline.deleteTrialReseller(req.user.partnerId, req.valid.params.id, req.valid.body, actorOf(req))));
router.post("/resellers/:id/reactivate", stockWriteLimiter, noImpersonation, validate({ params: id }),
  async (req, res) => noStore(res).json(await upline.reactivateReseller(req.user.partnerId, req.valid.params.id, actorOf(req))));
router.post("/resellers/:id/password", profileSensitiveLimiter, noImpersonation, validate({ params: id, body: z.object({ password: z.string().min(8).max(128) }).strict() }),
  async (req, res) => noStore(res).json(await upline.resetResellerPassword(req.user.partnerId, req.valid.params.id, req.valid.body.password, actorOf(req))));
router.post("/resellers/:id/chat", stockWriteLimiter, noImpersonation, validate({ params: id }),
  async (req, res) => noStore(res).json(await upline.childChat(req.user.partnerId, req.valid.params.id)));
/* ---------- Suporte com a revenda de cima (chat, WhatsApp, Telegram) ---------- */
router.get("/support/network", validate({ query: z.object({ q: z.string().trim().max(60).default("") }) }),
  async (req, res) => noStore(res).json(await upline.networkChat(req.user.partnerId, req.valid.query)));
router.get("/support/chat-summary", async (req, res) => noStore(res).json(await upline.chatSummary(req.user.partnerId)));
router.get("/support/upline", async (req, res) => noStore(res).json(await upline.uplineInfo(req.user.partnerId)));
router.post("/support/upline/chat", stockWriteLimiter, noImpersonation, async (req, res) => noStore(res).json(await upline.uplineChat(req.user.partnerId)));
router.post("/support/upline/:channel", stockWriteLimiter, noImpersonation, validate({ params: z.object({ channel: z.enum(["whatsapp", "telegram"]) }) }),
  async (req, res) => noStore(res).json(await upline.uplineLink(req.user.partnerId, req.valid.params.channel, actorOf(req))));
router.get("/support/contacts", async (req, res) => noStore(res).json(await upline.getSupportContacts(req.user.partnerId)));
router.put("/support/contacts", profileSensitiveLimiter, noImpersonation, validate({ body: z.object({ whatsapp: z.string().trim().max(40).default(""), telegram: z.string().trim().max(80).default("") }).strict() }),
  async (req, res) => noStore(res).json(await upline.saveSupportContacts(req.user.partnerId, req.valid.body, actorOf(req))));
router.post("/resellers", stockWriteLimiter, noImpersonation, validate({ body: newAccountBody }),
  async (req, res) => noStore(res).status(201).json(await svc.createChild(req.user.partnerId, req.valid.body, actorOf(req))));
router.post("/resellers/:id/renew", stockWriteLimiter, noImpersonation,
  validate({ params: id, body: z.object({ months, idempotencyKey: z.string().uuid() }).strict() }),
  async (req, res) => {
    if (req.valid.params.id === req.user.partnerId) throw new AppError(422, "USE_SELF_RENEW", "Para renovar o seu painel use a opção de renovação própria.");
    res.json(await svc.renewPanel(req.user.partnerId, { targetId: req.valid.params.id, ...req.valid.body }, actorOf(req)));
  });
router.get("/invite", async (req, res) => noStore(res).json(await invites.inviteLink(req.user.partnerId)));

/* Marca do painel (logo, nome e cor). Vale para a revenda e para a rede abaixo dela. */
router.get("/brand", async (req, res) => noStore(res).json(await brand.brandSettings(req.user.partnerId)));
router.put("/brand", stockWriteLimiter, validate({ body: z.object({
  name: z.string().trim().max(40).nullable().optional(),
  color: z.enum(brand.BRAND_COLORS).nullable().optional(),
  logo: z.string().max(160_000).nullable().optional() }).strict() }),
async (req, res) => noStore(res).json(await brand.saveBrand(req.user.partnerId, req.valid.body, actorOf(req))));
/* "Personalizar Sistema": tema dos aplicativos (nome, logo, fundo, cores e efeitos). */
router.use("/app-theme", themePanel);
router.post("/invite/rotate", stockWriteLimiter, noImpersonation,
  async (req, res) => noStore(res).json(await invites.rotateInviteLink(req.user.partnerId, actorOf(req))));
router.post("/resellers/:id/transfer-credits", stockWriteLimiter, noImpersonation,
  validate({ params: id, body: z.object({ quantity: z.number().int().min(1).max(100000), idempotencyKey: z.string().uuid() }).strict() }),
  async (req, res) => res.json(await svc.transferCredits(req.user.partnerId, { toId: req.valid.params.id, ...req.valid.body }, actorOf(req))));
router.post("/renew", stockWriteLimiter, noImpersonation,
  validate({ body: z.object({ months, idempotencyKey: z.string().uuid() }).strict() }),
  async (req, res) => res.json(await svc.renewPanel(req.user.partnerId, { targetId: req.user.partnerId, ...req.valid.body }, actorOf(req))));

router.get("/credits", pixReadLimiter, validate({ query: z.object({ ...pageQuery }) }), async (req, res) => {
  const [overview, ledger, payTo, orders, emergency] = await Promise.all([
    svc.overview(req.user.partnerId), listLedger({ partnerId: req.user.partnerId, ...req.valid.query }),
    network.payeeOf(req.panel), network.recentOrders(req.user.partnerId), network.emergencyView(req.panel),
  ]);
  // Sem Master acima, só uma Master compra (do admin ou da DeltaTV).
  const canBuy = payTo.ready && (overview.canBuyCredits || Boolean(req.panel.parentPartnerId) || overview.isTop);
  noStore(res).json({ balance: overview.credits, priceCents: overview.priceCents, rateCents: overview.priceCents,
    maxRecharge: overview.canBuyCredits ? 1000 : 36, monthlyFeeCents: overview.monthlyFeeCents, appRenew: overview.appRenew, priceTiers: overview.priceTiers, selling: overview.selling, minCredits: overview.minCredits, canBuy, canRecharge: canBuy, emergency, orders, ledger,
    payTo: { name: payTo.name, phone: payTo.phone }, kind: overview.canBuyCredits ? "credits" : "renewal" });
});
// Lucro e faixas por quantidade desta revenda para quem está logo abaixo (só se a administração liberou). null = padrão da rede.
const sellingBody = z.object({
  markup: z.object({ mode: z.enum(["fixed", "percent"]), value: z.number().int().min(0).max(1_000_000) }).strict().nullable().optional(),
  tiers: z.array(z.object({ min: z.number().int().min(2).max(1000), priceCents: z.number().int().min(100).max(1_000_000) }).strict()).max(20)
    .refine((rows) => new Set(rows.map((t) => t.min)).size === rows.length, "Há duas faixas com a mesma quantidade.")
    .transform((rows) => [...rows].sort((x, y) => x.min - y.min)).nullable().optional(),
}).strict().refine((b) => b.markup !== undefined || b.tiers !== undefined, "Informe o que mudar.");
router.put("/credits/selling", stockWriteLimiter, noImpersonation, validate({ body: sellingBody }),
  async (req, res) => noStore(res).json(await saveSelling(req.panel, req.valid.body, actorOf(req))));
router.get("/credits/ledger", pixReadLimiter, validate({ query: z.object({ ...pageQuery }) }), async (req, res) =>
  noStore(res).json(await listLedger({ partnerId: req.user.partnerId, ...req.valid.query })));
// O front só informa QUANTOS créditos (ou meses) quer; o valor é o preço do painel e o destino é quem está acima.
router.post("/credits", pixCreateLimiter, noImpersonation, validate({ body: z.object({ credits: z.number().int().min(1).max(1000), kind: z.enum(["credits", "monthly", "renewal", "emergency"]).optional() }).strict() }),
  async (req, res) => noStore(res).status(201).json(await network.createOrder({ partner: req.panel, user: req.user, actor: actorOf(req), ...req.valid.body })));
router.get("/credits/charges/:id", pixReadLimiter, validate({ params: id }), async (req, res) =>
  noStore(res).json(await network.getCharge(req.user.partnerId, req.valid.params.id)));
// Retorno da InfinitePay ao painel: os identificadores vêm na URL e são conferidos na API dela.
router.post("/credits/charges/:id/verify", stockWriteLimiter, validate({ params: id,
  body: z.object({ transactionNsu: z.string().regex(/^[\w-]{1,160}$/), slug: z.string().regex(/^[\w-]{1,160}$/) }).strict() }), async (req, res) => {
  await network.getCharge(req.user.partnerId, req.valid.params.id); // só o dono do pedido
  await network.verifyInfinitePay(req.valid.params.id, req.valid.body);
  noStore(res).json(await network.getCharge(req.user.partnerId, req.valid.params.id));
});
router.post("/credits/charges/:id/claim", stockWriteLimiter, noImpersonation, validate({ params: id }),
  async (req, res) => noStore(res).json(await network.claimOrder(req.user.partnerId, req.valid.params.id)));

/* ---------- Recebimento da Master: quem está abaixo dela paga para ela ---------- */
const masterOnly = (req, _res, next) => {
  if (!canBuyCredits(req.panel)) throw new AppError(403, "MASTER_REQUIRED", "Somente Revenda Master recebe pagamentos.");
  next();
};
const seller = (req) => ({ sellerId: req.user.partnerId });
router.get("/receiving", masterOnly, async (req, res) => noStore(res).json(await network.paymentSettings(req.user.partnerId)));
router.put("/receiving", masterOnly, noImpersonation, profileSensitiveLimiter, validate({ body: paymentBody }),
  async (req, res) => noStore(res).json(await network.savePayment(req.user.partnerId, req.valid.body, actorOf(req))));
// Tela Recebimentos: a conta que recebe dos clientes (toda revenda) e, para a Master, a da rede. Tudo num lugar só.
const role = (req) => ({ master: canBuyCredits(req.panel), house: isHouse(req.panel) ? { owner: req.panel.ownerAdminId } : null });
router.get("/receiving/account", async (req, res) => noStore(res).json(await receiving.receiving(req.user.partnerId, role(req))));
router.put("/receiving/account", noImpersonation, stockWriteLimiter, validate({ body: z.union([
  z.object({ fromNetwork: z.literal(true) }).strict(),
  z.object({ provider: z.enum(["mercadopago", "infinitepay"]), shared: z.boolean().optional(), mpToken: z.string().trim().max(200).optional(),
    ipHandle: z.string().trim().max(61).optional(), ipKey: z.string().trim().max(200).optional() }).strict(),
]) }), async (req, res) => noStore(res).json(await receiving.saveReceiving(req.user.partnerId, req.valid.body, actorOf(req), role(req))));
router.delete("/receiving/account", noImpersonation, stockWriteLimiter,
  async (req, res) => noStore(res).json(await receiving.disconnectReceiving(req.user.partnerId, actorOf(req), role(req))));
router.get("/sales", masterOnly, validate({ query: z.object({ ...pageQuery }) }),
  async (req, res) => noStore(res).json(await network.listOrders(seller(req), req.valid.query)));
router.post("/sales/:id/confirm", masterOnly, stockWriteLimiter, noImpersonation, validate({ params: id }),
  async (req, res) => noStore(res).json(await network.confirmOrder(seller(req), req.valid.params.id, actorOf(req))));
router.post("/sales/:id/reject", masterOnly, stockWriteLimiter, noImpersonation,
  validate({ params: id, body: z.object({ reason: z.string().trim().min(3).max(300) }).strict() }),
  async (req, res) => noStore(res).json(await network.rejectOrder(seller(req), req.valid.params.id, req.valid.body.reason, actorOf(req))));

/* ---------- DNS e código (1 DNS por código) ---------- */
const providerParams = z.object({ providerId: z.string().uuid() });
const providerBody = z.object({
  name: z.string().trim().min(2).max(120), baseUrl: z.string().trim().min(8).max(500),
  priority: z.number().int().min(0).max(1000).default(0), status: z.enum(["active", "disabled"]).default("active"),
});
const providerOut = (p) => ({ id: p.id, name: p.name, baseUrl: p.baseUrl, status: p.status, priority: p.priority, deliveryMode: p.deliveryMode });
const deleteRequest = z.object({
  confirmation: z.string().trim().min(1).max(160), reason: z.string().trim().max(400).optional(),
  replacementProviderId: z.string().uuid().nullable().optional(), force: z.boolean().optional(),
}).strict();
router.get("/providers", async (req, res) => res.json({ data: (await listProviders(req.user.partnerId)).map(providerOut) }));
router.post("/providers", macWriteLimiter, validate({ body: providerBody }), async (req, res) =>
  res.status(201).json(providerOut(await createProvider(req.user.partnerId, req.valid.body, actorOf(req)))));
router.patch("/providers/:providerId", macWriteLimiter, validate({ params: providerParams, body: partialInput(providerBody) }), async (req, res) =>
  res.json(providerOut(await updateProvider(req.user.partnerId, req.valid.params.providerId, req.valid.body, actorOf(req)))));
router.get("/providers/:providerId/deletion-preview", validate({ params: providerParams }), async (req, res) =>
  noStore(res).json(await providerDeletionPreview(req.user.partnerId, req.valid.params.providerId)));
router.delete("/providers/:providerId", macWriteLimiter, validate({ params: providerParams, body: deleteRequest }), async (req, res) =>
  res.json(await deleteProviderOperational(req.user.partnerId, req.valid.params.providerId, req.valid.body, actorOf(req), { retireUnusedCodes: true })));

const codeFields = {
  label: z.string().max(120).optional(),
  maxActivations: z.number().int().min(1).nullable().optional(),
  licenseMonths: z.null().optional(), // o painel envia null: no Painel de Revenda o código nunca tem licença
  expiresAt: z.coerce.date().nullable().optional(),
  providerId: z.string().uuid().nullable().optional(),
};
router.get("/codes/check", codeCheckLimiter, validate({ query: z.object({ code: z.string().max(40) }) }), async (req, res) =>
  res.json(await partners.checkCode(req.valid.query.code)));
router.get("/codes", async (req, res) => res.json({ data: await partners.listCodes(req.user.partnerId) }));
router.post("/codes", validate({ body: z.object({ code: z.string().trim().min(4).max(12).optional(), ...codeFields }).strict() }), async (req, res) =>
  res.status(201).json(await partners.createCode(req.user.partnerId, req.valid.body, actorOf(req), { oneServerPerCode: true })));
router.patch("/codes/:id", validate({ params: id, body: z.object(codeFields).partial().strict() }), async (req, res) =>
  res.json(await partners.updateCode(req.user.partnerId, req.valid.params.id, req.valid.body, actorOf(req), { oneServerPerCode: true })));
router.get("/codes/:id/deletion-preview", validate({ params: id }), async (req, res) =>
  noStore(res).json(await codeDeletionPreview(req.user.partnerId, req.valid.params.id)));
router.delete("/codes/:id", stockWriteLimiter, validate({ params: id, body: deleteRequest }), async (req, res) =>
  res.json(await deleteCodeOperational(req.user.partnerId, req.valid.params.id, req.valid.body, actorOf(req))));
router.post("/codes/:id/revoke", validate({ params: id }), async (req, res) => {
  await partners.revokeCode(req.user.partnerId, req.valid.params.id, actorOf(req));
  res.status(204).end();
});

/* ---------- Ativar pelo MAC com código de parceiro (sem lista M3U avulsa) ---------- */
router.post("/mac/configure", macWriteLimiter, validate({ body: z.object({
  mac: z.string().trim().min(12).max(17),
  configuration: z.object({ mode: z.literal("partner"), confirm: z.literal(true), code: z.string().trim().min(4).max(12),
    username: z.string().min(1).max(128), password: z.string().min(1).max(128) }).strict().optional(),
  // Mesmo acesso de outra TV desta revenda (cliente com vários aparelhos): servidor, usuário e senha são copiados aqui
  // no servidor — a senha nunca passa pelo painel.
  sameAs: z.string().uuid().optional(),
  // Opcional: cadastra (ou atualiza) o cliente dono da TV no mesmo passo da ativação.
  client: z.object({ name: z.string().max(400), phone: z.string().max(60).nullable().optional(), dueDate: z.string().max(10).nullable().optional(),
    priceCents: z.number().int().min(0).max(100000000).nullable().optional() }).strict().optional(),
  // Ou: a TV entra como mais um aparelho de um cliente que já existe.
  linkClientId: z.string().uuid().optional(),
}).strict().refine((b) => b.configuration || b.sameAs, { message: "Informe o acesso da TV." }) }), async (req, res) => {
  const partner = await reseller.loadReseller(req.user.partnerId);
  reseller.assertReseller(partner);
  let input = req.valid.body.configuration;
  if (!input) {
    const [a] = await sequelize.query(`SELECT a.credentials_enc AS enc, pc.code FROM activations a JOIN partner_codes pc ON pc.id = a.partner_code_id
        WHERE a.id = :id AND a.partner_id = :p AND a.status <> 'revoked' AND a.credentials_enc IS NOT NULL`,
    { replacements: { id: req.valid.body.sameAs, p: req.user.partnerId }, type: QueryTypes.SELECT });
    let creds = null;
    try { creds = a ? JSON.parse(decryptSecret(a.enc)) : null; } catch { creds = null; }
    if (!creds?.username || !creds?.password || !a.code) throw new AppError(409, "NO_ACCESS_TO_COPY", "Não foi possível copiar o acesso desta TV. Digite o usuário e a senha.");
    input = { mode: "partner", confirm: true, code: a.code, username: creds.username, password: creds.password };
  }
  const out = await reseller.configureByMac({ partner, actor: actorOf(req), mac: req.valid.body.mac, input });
  const c = req.valid.body.client;
  // A TV já foi ativada: se o cadastro do cliente falhar (ex.: limite do teste), a ativação não se perde.
  try {
    if (req.valid.body.linkClientId) await clientGroups.linkDevice({ partnerId: req.user.partnerId, clientId: req.valid.body.linkClientId, mac: req.valid.body.mac, actor: actorOf(req) });
    else if (c?.name?.trim()) await clientSvc.upsertClientByMac({ partnerId: req.user.partnerId, actor: actorOf(req), input: { ...c, mac: req.valid.body.mac } });
  } catch (e) { return res.json({ ...out, clientError: e.message }); }
  res.json(out);
});

/* ---------- Gerador de teste: API do painel IPTV (a dos bots de WhatsApp) cria o teste e a TV já ativa ---------- */
const deadpoolAccess = { access: z.enum(["panel", "own"]).optional(), userId: z.string().trim().max(80).optional() };
const genBody = z.object({
  panelType: z.enum(["xui", "xtream", "chatbot", "deadpool", "custom"]), planId: z.string().trim().max(9).optional(), ...deadpoolAccess,
  url: z.string().trim().max(1000).optional(), apiKey: z.string().trim().max(500).optional(),
  packageId: z.string().trim().max(40).optional(), bouquets: z.string().trim().max(300).optional(),
  method: z.enum(["", "auto", "GET", "POST"]).optional(), message: z.string().trim().max(200).optional(),
  headers: z.string().max(2000).optional(), body: z.string().max(4000).optional(),
  renewUrl: z.string().trim().max(1000).optional(), renewMethod: z.enum(["", "GET", "POST", "PUT"]).optional(),
  renewBody: z.string().max(4000).optional(), renewHeaders: z.string().max(2000).optional(),
  hours: z.number().int().min(1).max(72).default(4), maxConnections: z.number().int().min(1).max(5).default(1),
  dailyLimit: z.number().int().min(1).max(500).default(20), cooldownDays: z.number().int().min(0).max(365).default(30),
  enabled: z.boolean().optional(),
}).strict();
router.use("/whatsapp", whatsappPanel);
router.get("/trial-generators", async (req, res) => noStore(res).json(await trialGen.listGenerators(req.user.partnerId)));
router.put("/trial-generators/:providerId", validate({ params: providerParams, body: genBody }), async (req, res) =>
  noStore(res).json(await trialGen.saveGenerator(req.user.partnerId, req.valid.params.providerId, req.valid.body, actorOf(req))));
router.delete("/trial-generators/:providerId", validate({ params: providerParams }), async (req, res) =>
  noStore(res).json(await trialGen.removeGenerator(req.user.partnerId, req.valid.params.providerId, actorOf(req))));
router.post("/trial-generators/:providerId/plans", macWriteLimiter, validate({ params: providerParams, body: z.object({ ...deadpoolAccess, url: z.string().trim().max(1000).optional(), apiKey: z.string().trim().max(500).optional() }).strict() }), async (req, res) =>
  noStore(res).json(await trialGen.trialPlans(req.user.partnerId, req.valid.params.providerId, req.valid.body)));
router.post("/trial-generators/:providerId/check", macWriteLimiter, validate({ params: providerParams }), async (req, res) =>
  noStore(res).json(await trialGen.checkGenerator(req.user.partnerId, req.valid.params.providerId, actorOf(req))));
/* ---------- Renovação da linha no painel IPTV (quando o Pix é pago): o tipo e o acesso ficam no painel ---------- */
const packageId = z.string().trim().max(60).optional();
const renewalBody = z.object({
  type: z.enum(["neey", "login", "deadpool", "xui", "xtream", "sigma", "sigma_login", "painel_api", "chatbot", "client_api", "activation", "custom"]),
  url: z.string().trim().max(1000).optional(), apiKey: z.string().trim().max(1000).optional(), secret: z.string().trim().max(500).optional(),
  userId: z.string().trim().max(80).optional(), method: z.enum(["", "GET", "POST", "PUT", "PATCH"]).optional(), message: z.string().trim().max(200).optional(),
  headers: z.string().max(2000).optional(), body: z.string().max(4000).optional(), panelName: z.string().trim().max(40).optional(), panelUrl: z.string().trim().max(300).optional(),
  packages: z.object({ 1: packageId, 3: packageId, 6: packageId, 12: packageId }).strict().optional(), bouquets: z.string().trim().max(300).optional(), newPackage: z.string().trim().max(120).optional(),
}).strict();
const lineBody = { username: z.string().trim().min(1).max(128), months: z.number().int().min(1).max(12).default(1) };
/* ---------- Painéis IPTV: cadastro (nome, tipo e acesso) com os DNS dentro ---------- */
const panelParams = z.object({ panelId: z.string().uuid() });
const panelBody = z.object({ name: z.string().trim().min(2).max(60), config: renewalBody, providerIds: z.array(z.string().uuid()).max(200).optional() }).strict();
router.use("/panels/navegador", sigmaTela); // antes de /panels/:panelId
router.get("/panels/integracao-sigma/paineis/:panelId/tvs", validate({ params: z.object({ panelId: z.string().uuid() }) }), async (req, res) =>
  noStore(res).json(await tvsOfUsers(req.user.partnerId, await panelClient.sigmaTvUsers(req.user.partnerId, req.valid.params.panelId))));
router.use("/panels/integracao-sigma", integracaoTela); // antes de /panels/:panelId
router.get("/panels", async (req, res) => noStore(res).json(await iptvPanels.listPanels(req.user.partnerId)));
router.post("/panels", macWriteLimiter, noImpersonation, validate({ body: panelBody }), async (req, res) =>
  noStore(res).status(201).json(await iptvPanels.savePanel(req.user.partnerId, null, req.valid.body, actorOf(req))));
router.patch("/panels/:panelId", macWriteLimiter, noImpersonation, validate({ params: panelParams, body: panelBody.partial() }), async (req, res) =>
  noStore(res).json(await iptvPanels.savePanel(req.user.partnerId, req.valid.params.panelId, req.valid.body, actorOf(req))));
router.delete("/panels/:panelId", macWriteLimiter, noImpersonation, validate({ params: panelParams }), async (req, res) =>
  noStore(res).json(await iptvPanels.removePanel(req.user.partnerId, req.valid.params.panelId, actorOf(req))));
// Painel extra: o valor e a data são calculados no servidor e o dinheiro vai para a rede, nunca para o Master acima.
router.post("/panels/:panelId/pay", pixCreateLimiter, noImpersonation, validate({ params: panelParams, body: z.object({ months: z.number().int().min(1).max(12) }).strict() }), async (req, res) =>
  noStore(res).status(201).json(await network.createExtraPanelOrder({ partner: req.panel, user: req.user, actor: actorOf(req), panelId: req.valid.params.panelId, months: req.valid.body.months })));
// Teste de integração (novidade): uma etapa por chamada. "create" e "renew" mexem no painel e exigem a confirmação da tela.
router.post("/panels/integration", panelReadLimiter, noImpersonation, requireFeature("teste-integracao"), validate({ body: z.object({ panelId: z.string().uuid().optional(), config: renewalBody.optional(), step: z.enum(STEPS),
  username: z.string().trim().max(128).optional(), months: z.number().int().min(1).max(12).optional(), confirm: z.boolean().optional() }).strict()
  .refine((v) => v.panelId || v.config, "Escolha o painel.").refine((v) => v.confirm || !["create", "renew"].includes(v.step), "Confirme antes de testar esta parte.") }), async (req, res) =>
  noStore(res).json(await runIntegrationStep(req.user.partnerId, req.valid.body, actorOf(req))));
router.get("/panels/:panelId/quote", validate({ params: panelParams, query: z.object({ months: z.coerce.number().int().min(1).max(12).default(1) }) }), async (req, res) =>
  noStore(res).json(await quoteExtra(req.user.partnerId, req.valid.params.panelId, req.valid.query.months)));
router.post("/panels/:panelId/check", panelReadLimiter, noImpersonation, validate({ params: panelParams, body: z.object({ fresh: z.boolean().default(false) }) }), async (req, res) =>
  noStore(res).json(await iptvPanels.checkPanel(req.user.partnerId, req.valid.params.panelId, req.valid.body)));
router.post("/panels/:panelId/domains", panelReadLimiter, noImpersonation, validate({ params: panelParams, body: z.object({ join: z.boolean().default(false) }).strict() }), async (req, res) =>
  noStore(res).json(await iptvPanels.panelDomains(req.user.partnerId, req.valid.params.panelId, req.valid.body, actorOf(req))));
router.put("/providers/:providerId/panel", macWriteLimiter, noImpersonation, validate({ params: providerParams, body: z.object({ panelId: z.string().uuid().nullable() }).strict() }), async (req, res) =>
  noStore(res).json(await iptvPanels.moveDns(req.user.partnerId, req.valid.params.providerId, req.valid.body.panelId, actorOf(req))));
router.post("/panels/:panelId/renewal/preview", macWriteLimiter, validate({ params: panelParams, body: z.object(lineBody).strict() }), async (req, res) =>
  noStore(res).json(await panelRenew.previewRenewal(req.user.partnerId, req.valid.params.panelId, req.valid.body)));
// Renova de verdade (gasta crédito no painel IPTV): exige a confirmação explícita da tela.
router.post("/panels/:panelId/renewal/test", macWriteLimiter, noImpersonation,
  validate({ params: panelParams, body: z.object({ ...lineBody, confirm: z.literal(true) }).strict() }), async (req, res) =>
    noStore(res).json(await panelRenew.testRenewal(req.user.partnerId, req.valid.params.panelId, req.valid.body, actorOf(req))));
/* Cliente novo criado no painel IPTV (não é teste) e já ativado na TV. */
router.get("/panels/:panelId/packages", panelReadLimiter, noImpersonation, validate({ params: panelParams }), async (req, res) =>
  noStore(res).json(await panelClient.panelPackages(req.user.partnerId, req.valid.params.panelId)));
router.post("/mac/panel-client", macWriteLimiter, noImpersonation, validate({ body: z.object({
  mac: z.string().trim().min(12).max(17).nullable().default(null), panelId: z.string().uuid().optional(), providerId: z.string().uuid().optional(), name: z.string().trim().min(1).max(120), phone: z.string().trim().max(30).nullable().optional(),
  packageName: z.string().trim().max(120).default(""), vodPackage: z.string().trim().max(60).default(""), connections: z.number().int().min(1).max(10).default(1), months: z.number().int().min(1).max(12).default(1),
  priceCents: z.number().int().min(0).max(10_000_000).nullable().default(null),
}).strict() }), async (req, res) => noStore(res).json(await panelClient.createPanelClient(req.user.partnerId, req.valid.body, actorOf(req))));
/* Clientes que já existem no painel IPTV: ver, editar, renovar, mostrar o acesso, apagar e pôr numa TV. */
// TVs do DeltaTV nos DNS do painel, com o usuário da lista de cada uma. Só dados daqui: pode atualizar em tempo real sem entrar no painel IPTV.
async function tvsOfUsers(partnerId, users) {
  const rows = (await clientSvc.clientsByMac(partnerId, [...users.keys()])).filter((r) => r.device);
  await fillTvs(partnerId, rows);
  return { tvs: rows.map((r) => ({ ...r, username: users.get(r.mac) })), latestVersions: await latestVersions().catch(() => ({})) };
}
router.get("/panels/:panelId/tvs", validate({ params: panelParams }), async (req, res) =>
  noStore(res).json(await tvsOfUsers(req.user.partnerId, await panelClient.panelTvUsers(req.user.partnerId, req.valid.params.panelId))));
router.get("/panels/:panelId/clients", panelReadLimiter, noImpersonation, validate({ params: panelParams }), async (req, res) =>
  noStore(res).json(await panelClient.panelClients(req.user.partnerId, req.valid.params.panelId)));
// Apagar no painel: "trash" vai para a lixeira; "purge" é definitivo. A tela pede confirmação nos dois.
const panelDeleteBody = z.object({ panelClientId: z.string().trim().min(1).max(80), username: z.string().trim().min(1).max(128), confirm: z.literal(true) }).strict();
for (const [path, purge] of [["trash", false], ["purge", true]])
  router.post(`/panels/:panelId/clients/${path}`, macWriteLimiter, noImpersonation, validate({ params: panelParams, body: panelDeleteBody }), async (req, res) =>
    noStore(res).json(await panelClient.deletePanelClient(req.user.partnerId, req.valid.params.panelId, { ...req.valid.body, purge }, actorOf(req))));
router.post("/panels/:panelId/clients/empty-trash", macWriteLimiter, noImpersonation, validate({ params: panelParams,
  body: z.object({ ids: z.array(z.string().min(1).max(80)).min(1).max(5000), confirm: z.literal(true) }).strict() }), async (req, res) =>
  noStore(res).json(await panelClient.emptyPanelTrash(req.user.partnerId, req.valid.params.panelId, req.valid.body, actorOf(req))));
const panelRef = { panelClientId: z.string().trim().min(1).max(80), username: z.string().trim().min(1).max(128) };
router.patch("/panels/:panelId/clients", macWriteLimiter, noImpersonation, validate({ params: panelParams, body: z.object({ ...panelRef, syncCard: z.boolean().default(false),
  patch: z.object({ name: z.string().trim().min(2).max(120).optional(), phone: z.string().trim().max(30).optional(), packageName: z.string().trim().min(1).max(120).optional(),
    connections: z.number().int().min(1).max(10).optional(), until: z.string().date().optional(), priceCents: z.number().int().min(0).max(10_000_000).optional(), notes: z.string().trim().max(500).optional(), vodPackage: z.string().trim().min(1).max(60).optional(),
  }).strict().refine((v) => Object.keys(v).length > 0, "Nada para mudar.") }).strict() }), async (req, res) =>
  noStore(res).json(await panelClient.updatePanelClient(req.user.partnerId, req.valid.params.panelId, req.valid.body, actorOf(req))));
router.post("/panels/:panelId/clients/renew", macWriteLimiter, noImpersonation, validate({ params: panelParams,
  body: z.object({ username: panelRef.username, months: z.number().int().min(1).max(36), packageId: z.string().trim().max(60).optional(), syncCard: z.boolean().default(false), confirm: z.literal(true) }).strict() }), async (req, res) =>
  noStore(res).json(await panelClient.renewPanelClient(req.user.partnerId, req.valid.params.panelId, req.valid.body, actorOf(req))));
router.post("/panels/:panelId/clients/block", macWriteLimiter, noImpersonation, validate({ params: panelParams, body: z.object({ ...panelRef, on: z.boolean(), confirm: z.literal(true) }).strict() }), async (req, res) =>
  noStore(res).json(await panelClient.blockPanelClient(req.user.partnerId, req.valid.params.panelId, req.valid.body, actorOf(req))));
router.post("/panels/:panelId/clients/courtesy", macWriteLimiter, noImpersonation, validate({ params: panelParams, body: z.object({ ...panelRef, days: z.number().int().min(1).max(365), syncCard: z.boolean().default(false), confirm: z.literal(true) }).strict() }), async (req, res) =>
  noStore(res).json(await panelClient.courtesyPanelClient(req.user.partnerId, req.valid.params.panelId, req.valid.body, actorOf(req))));
router.post("/panels/:panelId/clients/resync", macWriteLimiter, noImpersonation, validate({ params: panelParams, body: z.object(panelRef).strict() }), async (req, res) =>
  noStore(res).json(await panelClient.resyncPanelClient(req.user.partnerId, req.valid.params.panelId, req.valid.body, actorOf(req))));
router.post("/panels/:panelId/clients/access", macWriteLimiter, noImpersonation, validate({ params: panelParams, body: z.object(panelRef).strict() }), async (req, res) =>
  noStore(res).json(await panelClient.panelClientAccess(req.user.partnerId, req.valid.params.panelId, req.valid.body, actorOf(req))));
router.post("/mac/panel-activate", macWriteLimiter, noImpersonation, validate({ body: z.object({
  mac: z.string().trim().min(12).max(17), panelId: z.string().uuid().optional(), providerId: z.string().uuid().optional(), panelClientId: z.string().trim().min(1).max(80) }).strict() }),
async (req, res) => noStore(res).json(await panelClient.activatePanelClient(req.user.partnerId, req.valid.body, actorOf(req))));
/* Histórico de testes: listar e apagar (apagado, a TV/o WhatsApp volta a poder ganhar teste). Só da própria revenda. */
router.get("/trials", validate({ query: z.object({ ...pageQuery, q: z.string().max(60).optional(),
  checks: z.enum(["true", "false"]).transform((v) => v === "true").optional() }) }),
async (req, res) => noStore(res).json(await trialGen.listTrials(req.user.partnerId, req.valid.query)));
router.post("/trials/delete", macWriteLimiter, validate({ body: z.object({
  ids: z.array(z.string().uuid()).max(100).optional(), mac: z.string().trim().max(32).optional() }).strict() }),
async (req, res) => noStore(res).json(await trialGen.deleteTrials(req.user.partnerId, req.valid.body, actorOf(req))));
router.post("/mac/trial", macWriteLimiter, validate({ body: z.object({
  mac: z.string().trim().min(12).max(17), providerId: z.string().uuid().nullable().optional(),
  client: z.object({ name: z.string().max(120), phone: z.string().max(60).nullable().optional() }).strict().optional(),
}).strict() }), async (req, res) => noStore(res).json(await trialGen.generateTrialForMac(req.user.partnerId, req.valid.body, actorOf(req))));

// Botão "Ler QR Code da TV": o QR traz um código temporário do aparelho; aqui ele vira o MAC (não concede nada).
router.post("/pair/resolve", pairingResolveLimiter, validate({ body: z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{20,200}$/) }).strict() }),
  async (req, res) => noStore(res).json(await resolvePairing(req.valid.body.token)));

/* ---------- Aparelhos ativados ---------- */
router.get("/devices/presence", async (req, res) =>
  noStore(res).json({ online: await countOnlineForPartner(req.user.partnerId), windowSeconds: env.presenceWindowSeconds }));
router.get("/devices", validate({ query: z.object({ ...pageQuery, q: z.string().max(40).optional(), online: z.enum(["true", "false"]).optional(),
  status: z.enum(["active", "blocked", "revoked"]).optional(), showRemoved: z.enum(["true", "false"]).transform((v) => v === "true").optional() }) }),
async (req, res) => {
  const out = await devices.listActivations(req.valid.query, scope(req));
  // Nome do cliente (cadastro da revenda) ao lado do MAC.
  const macs = [...new Set((out.data || []).map((a) => String(a.mac || "").trim().toUpperCase()).filter(Boolean))];
  if (macs.length) {
    const rows = await sequelize.query(`SELECT upper(trim(mac)) AS mac, name FROM reseller_clients WHERE partner_id=:p AND upper(trim(mac)) IN (:macs)`,
      { replacements: { p: req.user.partnerId, macs }, type: QueryTypes.SELECT });
    const names = new Map(rows.map((r) => [r.mac, r.name]));
    for (const a of out.data) a.clientName = names.get(String(a.mac || "").trim().toUpperCase()) || null;
  }
  // Versão mais nova publicada na Loja por sistema: o painel marca as TVs com o app desatualizado.
  res.json({ ...out, latestVersions: await latestVersions().catch(() => ({})) });
});
const bulkIds = z.array(z.string().uuid()).min(1).max(100).refine((v) => new Set(v).size === v.length, "IDs duplicados");
for (const action of ["revoke", "delete"]) {
  router.post(`/devices/bulk-${action}`, macWriteLimiter, validate({ body: z.object({ ids: bulkIds, reason: z.string().trim().min(3).max(500),
    ...(action === "delete" ? { confirmation: z.literal("EXCLUIR") } : {}) }).strict() }),
  async (req, res) => res.json(await bulkScopedActivation(action, req.valid.body.ids, req.valid.body, actorOf(req), scope(req))));
}
router.get("/devices/:id/lists", validate({ params: id }), async (req, res) =>
  noStore(res).json(await tvLists.listsForActivation({ activationId: req.valid.params.id, partnerId: req.user.partnerId })));
// Nome do cliente desta TV (Dispositivos): atualiza o cadastro do MAC ou cria um só com o nome. Só TVs desta revenda.
router.post("/devices/:id/name", macWriteLimiter, validate({ params: id, body: z.object({ name: z.string().trim().min(1).max(120) }).strict() }),
async (req, res) => {
  const [a] = await sequelize.query(`SELECT trim(mac) AS mac FROM activations WHERE id = :id AND partner_id = :p`,
    { replacements: { id: req.valid.params.id, p: req.user.partnerId }, type: QueryTypes.SELECT });
  if (!a?.mac) throw new AppError(404, "NOT_FOUND", "TV não encontrada nesta conta.");
  noStore(res).json(await clientSvc.upsertClientByMac({ partnerId: req.user.partnerId, actor: actorOf(req), input: { mac: a.mac, name: req.valid.body.name } }));
});
// Clientes e TVs: trocar usuário/senha da lista e migrar a TV de DNS (só esta TV; ela recarrega o acesso na hora).
router.get("/devices/:id/access", validate({ params: id }), async (req, res) => noStore(res).json(await tvAccess.accessInfo(req.user.partnerId, req.valid.params.id)));
router.post("/devices/:id/credentials", macWriteLimiter, validate({ params: id, body: z.object({
  username: z.string().trim().min(1).max(128), password: z.string().max(128).optional().default(""), force: z.boolean().optional() }).strict() }),
async (req, res) => noStore(res).json(await tvAccess.changeCredentials(req.user.partnerId, req.valid.params.id, req.valid.body, actorOf(req))));
router.post("/devices/:id/migrate-dns", macWriteLimiter, validate({ params: id, body: z.object({ toId: z.string().uuid(), force: z.boolean().optional(), addToCode: z.boolean().optional() }).strict() }),
  async (req, res) => noStore(res).json(await tvAccess.migrateOne(req.user.partnerId, req.valid.params.id, req.valid.body, actorOf(req))));
router.post("/devices/:id/remove-list", macWriteLimiter,
  validate({ params: id, body: z.object({ reason: z.string().trim().min(3).max(500).optional(), activationId: z.string().uuid().optional() }).strict() }),
  async (req, res) => res.json(await tvLists.removeListForActivation({ activationId: req.valid.params.id, partnerId: req.user.partnerId,
    targetActivationId: req.valid.body.activationId, reason: req.valid.body.reason, actor: actorOf(req) })));
// Controle remoto da TV (tudo pelo WebSocket da TV; sem WebSocket cai no long-poll HTTPS automaticamente).
// Atualizar catálogo, limpar cache e enviar mensagem. "Apagar lista" é POST /devices/:id/remove-list (acima).
// Comunicado em massa: SOMENTE as TVs da própria conta (o id vem do token; revendas abaixo não são afetadas).
router.use("/broadcast", broadcastRouter(req => ({ global: false, partner: req.user.partnerId }), { history: true }));
router.get("/devices/:id/remote", validate({ params: id }), async (req, res) =>
  noStore(res).json(await remoteControlOverview(req.valid.params.id, req.user.partnerId)));
router.post("/devices/:id/remote", macWriteLimiter,
  validate({ params: id, body: z.object({
    type: z.enum(["refresh-catalog", "clear-cache", "reset-app", "show-message", "sync-access", "ping"]),
    note: z.string().trim().max(180).optional(), targetActivationId: z.string().uuid().optional() }).strict() }),
  async (req, res) => noStore(res).status(202).json(await queueRemoteCommand({ activationId: req.valid.params.id,
    ...req.valid.body, actor: actorOf(req), partnerId: req.user.partnerId })));

// Saúde dos servidores (DNS) da conta: mesmos dados dos painéis Parceiro e Admin.
router.get("/dns-health", async (req, res) => {
  const [ov, quality, alerts] = await Promise.all([
    dnsOverview(req.user.partnerId),
    providerQuality(req.user.partnerId).catch(() => []),
    recentQualityAlerts(req.user.partnerId).catch(() => []),
  ]);
  const q = new Map((Array.isArray(quality) ? quality : []).map((x) => [x.providerId ?? x.id, x]));
  const extras = await dnsHealthExtras(req.user.partnerId, ov.providers.map((p) => p.id))
    .catch(() => ({ byId: new Map(), totals: null, slowMs: null }));
  noStore(res).json({
    monitorEnabled: ov.monitorEnabled,
    autoPriority: ov.autoPriority,
    slowMs: extras.slowMs,
    totals: extras.totals,
    providers: ov.providers.map((p) => ({ id: p.id, name: p.name, baseUrl: p.baseUrl, status: p.status, priority: p.priority, effectivePriority: p.effectivePriority,
      health: p.health, availability: p.availability, quality: q.get(p.id) ?? null, ...(extras.byId.get(p.id) || {}) })),
    alerts: Array.isArray(alerts) ? alerts : [],
  });
});
router.get("/dns-health/:providerId/detail", validate({ params: providerParams }), async (req, res) => {
  const provider = await PartnerProvider.findOne({ where: { id: req.valid.params.providerId, partnerId: req.user.partnerId, deletedAt: null }, attributes: ["id"] });
  if (!provider) throw new AppError(404, "NOT_FOUND", "Servidor não encontrado.");
  noStore(res).json(await dnsHealthDetail(provider.id));
});
router.get("/dns-health/:providerId/history", validate({ params: providerParams }), async (req, res) => {
  const provider = await PartnerProvider.findOne({ where: { id: req.valid.params.providerId, partnerId: req.user.partnerId, deletedAt: null }, attributes: ["id"] });
  if (!provider) throw new AppError(404, "NOT_FOUND", "Servidor não encontrado.");
  noStore(res).json({ data: await ProviderHealthEvent.findAll({ where: { providerId: provider.id }, order: [["occurredAt", "DESC"]], limit: 50, raw: true }) });
});
// Migrar TVs de um DNS para outro (prévia com teste de contas no destino; depois executa).
const migrateBody = z.object({ toId: z.string().uuid(), activationIds: z.array(z.string().uuid()).min(1).max(2000).nullable().optional(),
  codeIds: z.array(z.string().uuid()).min(1).max(500).nullable().optional(), force: z.boolean().optional() }).strict()
  .refine((b) => !(b.activationIds && b.codeIds), { message: "Escolha TVs ou códigos, não os dois." });
router.get("/dns-health/:providerId/migrate/tvs", validate({ params: providerParams,
  query: z.object({ q: z.string().trim().max(60).optional(), page: z.coerce.number().int().min(1).default(1) }) }),
async (req, res) => noStore(res).json(await migrationTvs(req.user.partnerId, req.valid.params.providerId, req.valid.query)));
router.post("/dns-health/:providerId/migrate/preview", validate({ params: providerParams, body: migrateBody }),
  async (req, res) => noStore(res).json(await previewMigration(req.user.partnerId, req.valid.params.providerId,
    { toId: req.valid.body.toId, activationIds: req.valid.body.activationIds || null, codeIds: req.valid.body.codeIds || null })));
router.post("/dns-health/:providerId/migrate", macWriteLimiter, validate({ params: providerParams, body: migrateBody }),
  async (req, res) => noStore(res).json(await migrateTvs(req.user.partnerId, req.valid.params.providerId,
    { toId: req.valid.body.toId, activationIds: req.valid.body.activationIds || null, codeIds: req.valid.body.codeIds || null,
      force: !!req.valid.body.force }, actorOf(req))));
router.get("/devices/:id", validate({ params: id }), async (req, res) => res.json(await devices.getActivation(req.valid.params.id, scope(req))));
for (const action of ["block", "unblock", "revoke"]) {
  router.post(`/devices/:id/${action}`, macWriteLimiter, validate({ params: id, body: z.object({ reason: z.string().trim().min(3).max(500).optional() }) }), async (req, res) => {
    await devices.changeActivation(req.valid.params.id, action, { reason: req.valid.body.reason, actor: actorOf(req), scope: scope(req), blockedBy: "partner" });
    res.json(await devices.getActivation(req.valid.params.id, scope(req)));
  });
}
router.delete("/devices/:id", macWriteLimiter,
  validate({ params: id, body: z.object({ confirmMac: z.string().trim().min(11).max(30), reason: z.string().trim().min(3).max(500) }).strict() }),
  async (req, res) => res.json(await deleteScopedActivation(req.valid.params.id, req.valid.body, actorOf(req), scope(req))));

export default router;
