import { partnerClientAppsRouter, partnerAppUnlinkedRouter } from "../client-apps/client-app.routes.js";
import { emergencyRoutes } from "../provider-monitor/emergency.routes.js";
import { AppError } from "../../shared/errors.js";
import { partnerNetworkCharges } from "../network-finance/finance.routes.js";
import { deleteScopedActivation, bulkScopedActivation } from "../admin-deletion.service.js";
import {contentPortalAccessGuard} from "../partner-portal-sales/sales.service.js";
import { networkResourceGuard, effectiveResources } from "../distribution/network.resources.js";
import { partnerNetwork } from "../distribution/network.routes.js";
import { partnerMasterPixRouter } from "../distribution/master-pix.routes.js";
import { queueRemoteCommand, remoteControlOverview } from '../../realtime/remote-control.service.js';
import { auditParams, auditRead } from '../connection-audit/routes.js';
import { partnerHelpRoutes } from "../help/help.routes.js";
import { Router } from "express";
import { partnerRouter as whiteLabelApps } from "../white-label/white-label.routes.js";
import { resellerServerMonitor } from "../provider-monitor/visibility.routes.js";
import { partnerNotificationRoutes } from "../notifications/notification.routes.js";
import { z } from "zod";
import { sequelize, Partner } from "../../db/models/index.js";
import { validate, partialInput } from "../../shared/validate.js";
import { pageQuery } from "../../shared/pagination.js";
import { notFound } from "../../shared/errors.js";
import { actorOf } from "../../shared/audit.js";
import { authenticate, requirePartnerRole, portalPermissionGate } from "../../middleware/authenticate.js";
import * as devices from "../devices/device.service.js";
import * as partners from "../partners/partner.service.js";
import { listInvoices } from "../billing/billing.service.js";
import { effectivePartnerStatus } from "../access/access.policy.js";
import { listProviders, createProvider, updateProvider } from "../providers/provider.service.js";
import {codeDeletionPreview,deleteCodeOperational,providerDeletionPreview,deleteProviderOperational} from "../providers/operational-deletion.service.js";
import { codeCheckLimiter, macLookupLimiter, macWriteLimiter, stockLookupLimiter, stockWriteLimiter } from "../../middleware/security.js";
import * as stock from "../stock/stock.service.js";
import { activateDirect } from "../stock/direct-device-activation.service.js";
import { activateLicense } from "../activations/activation.service.js";
import { clearMirrorAuth } from "../mirror/mirror.cache.js";
import { audit } from "../../shared/audit.js";
import * as reseller from "../devices/reseller-devices.service.js";
import * as tvLists from "../devices/device-lists-manage.service.js";
import * as resellerLicenses from "../licenses/reseller-licenses.service.js";
import { isPendingSignup } from "../partners/reseller-signup.service.js";
import clientsRoutes from "../clients/client.routes.js";
import { partnerCommerce } from "../commerce/commerce.routes.js";
import { partnerRouter as pixRoutes } from "../pix/pix.routes.js";
import { partnerRouter as creditRoutes } from "../credits/credit.routes.js";
import { configurationSchema } from "../devices/device-config.schema.js";
import { countOnlineForPartner } from "../devices/presence.js";
import { partnerRouter as webAccessRoutes } from "../web/web.routes.js";
import { partnerRouter as appDownloadsRoutes } from "../downloads/download.routes.js";
import { env } from "../../config/env.js";
import {getServicePlan} from "../service-plans/plan.service.js";
import { panelDashboard } from "./panel-dashboard.service.js";

/**
 * Portal do parceiro (/api/v1/partner). ISOLAMENTO: o partnerId vem EXCLUSIVAMENTE do token do usuário
 * (req.user.partnerId). Nenhuma rota aceita partnerId do cliente; ids de outros parceiros resultam em 404.
 */
const router = Router();
router.use(authenticate, requirePartnerRole, portalPermissionGate);
// O contrato do Painel do Parceiro cobre também as ferramentas white-label servidas em /partner.
// Sem contrato comercial registrado, as parcerias legadas não mudam de comportamento.
router.use(async(req,_res,next)=>{
  if(!(req.method==="GET" && (req.path==="/me" || req.path.startsWith("/network-charges"))))await contentPortalAccessGuard(req.user.partnerId);
  next();
});
router.use("/network-charges",partnerNetworkCharges);
router.use(networkResourceGuard);
router.use("/notifications", partnerNotificationRoutes);
router.use("/help", partnerHelpRoutes);
router.use("/server-monitor", resellerServerMonitor);
router.use("/emergency-dns",emergencyRoutes(req=>req.user.partnerId));
router.get("/service-plan",async(req,res)=>res.set("Cache-Control","no-store").json(await getServicePlan(req.user.partnerId)));
router.use("/pix", pixRoutes);
router.use("/credits", creditRoutes);
router.use("/network/master-pix", partnerMasterPixRouter);
router.use("/network", partnerNetwork);
router.use("/clients", clientsRoutes);
router.use("/commerce", partnerCommerce);
router.use("/web-access", webAccessRoutes);
router.use("/app-downloads", appDownloadsRoutes);
router.use("/white-label", whiteLabelApps);
router.use("/apps", partnerClientAppsRouter);
router.use("/devices/unlinked", partnerAppUnlinkedRouter);
const scope = (req) => ({ partnerId: req.user.partnerId });
const id = z.object({ id: z.string().uuid() });
router.get("/devices/:id/connection-audit", auditParams, auditRead(true));
router.get('/devices/:id/support', validate({ params: id }), async (req,res) => {
  const { supportForActivation } = await import('../support/support.service.js');
  res.set('Cache-Control','no-store').json(await supportForActivation(req.valid.params.id,req.user.partnerId));
});
router.get('/devices/:id/remote', validate({ params: id }), async(req,res)=>
  res.set('Cache-Control','no-store').json(await remoteControlOverview(req.valid.params.id,req.user.partnerId)));
router.post('/devices/:id/remote', macWriteLimiter,
  validate({ params: id, body: z.object({ type:z.enum(['refresh-catalog','switch-list','sync-access','ping','diagnose','show-message','set-telemetry','failover','test-expiry-notice','clear-cache','reset-app']),
    targetActivationId:z.string().uuid().optional(),telemetryIntervalSeconds:z.number().int().min(45).max(180).optional(),note:z.string().trim().max(300).optional(),testDaysLeft:z.number().int().min(0).max(30).optional() }).strict() }),
  async(req,res)=>res.status(202).json(await queueRemoteCommand({activationId:req.valid.params.id,
    ...req.valid.body, actor:actorOf(req), partnerId:req.user.partnerId})));


// Números da tela inicial do portal do revendedor (somente leitura, escopo do token).
router.get("/dashboard", async (req, res) =>
  res.set("Cache-Control", "no-store").json(await panelDashboard(req.user.partnerId)));

router.get("/me", async (req, res) => {
  const p = await Partner.findByPk(req.user.partnerId, {
    attributes: { include: [[sequelize.literal(`(SELECT count(*) FROM activations a WHERE a.partner_id = "Partner".id AND a.status <> 'revoked')`), "deviceCount"]] },
  });
  if (!p) throw notFound("Parceiro");
  res.json({
    id: p.id, name: p.name, slug: p.slug, kind: p.kind, status: p.status, effectiveStatus: effectivePartnerStatus(p),
    pendingApproval: isPendingSignup(p), statusReason: p.status === "active" ? null : p.statusReason,
    startsAt: p.startsAt, endsAt: p.endsAt, deviceLimit: p.deviceLimit, deviceCount: Number(p.get("deviceCount")),
    billingModel: p.billingModel, dueDay: p.dueDay, graceDays: p.graceDays,
    distributionRole: p.distributionRole || null,
  });
});

// Contagem leve de aparelhos online (só deste parceiro). Declarada ANTES de /devices/:id.
router.get("/devices/presence", async (req, res) =>
  res.set("Cache-Control", "no-store").json({ online: await countOnlineForPartner(req.user.partnerId), windowSeconds: env.presenceWindowSeconds }));
router.get("/devices", validate({ query: z.object({ ...pageQuery, q: z.string().max(40).optional(), online: z.enum(["true", "false"]).optional(), status: z.enum(["active", "blocked", "revoked"]).optional(), showRemoved: z.enum(["true", "false"]).transform(v => v === "true").optional() }) }), async (req, res) =>
  res.json(await devices.listActivations(req.valid.query, scope(req))));
const deviceDeleteInput = z.object({ confirmMac: z.string().trim().min(11).max(30), reason: z.string().trim().min(3).max(500) }).strict();
const deviceBulkInput = z.object({ ids: z.array(z.string().uuid()).min(1).max(100), reason: z.string().trim().min(3).max(500), confirmation: z.literal("EXCLUIR").optional() }).strict();
router.delete("/devices/:id", macWriteLimiter, validate({ params: id, body: deviceDeleteInput }), async(req,res) =>
  res.json(await deleteScopedActivation(req.valid.params.id,req.valid.body,actorOf(req),scope(req))));
for (const action of ["delete", "revoke"]) router.post(`/devices/bulk-${action}`,macWriteLimiter,
  validate({ body: deviceBulkInput }),async(req,res)=>{
    if(action==="delete" && req.valid.body.confirmation!=="EXCLUIR")
      throw new AppError(422,"CONFIRMATION_REQUIRED","Digite EXCLUIR para confirmar o lote.");
    res.json(await bulkScopedActivation(action,req.valid.body.ids,req.valid.body,actorOf(req),scope(req)));
  });
// Listas da TV a partir de um item de "Meus dispositivos" (parceiro e revenda). Só as listas do próprio parceiro/revenda.
router.get("/devices/:id/lists", validate({ params: id }), async (req, res) =>
  res.set("Cache-Control", "no-store").json(await tvLists.listsForActivation({ activationId: req.valid.params.id, partnerId: req.user.partnerId })));
router.post("/devices/:id/remove-list", macWriteLimiter,
  validate({ params: id, body: z.object({ reason: z.string().trim().min(3).max(500).optional(), activationId: z.string().uuid().optional() }).strict() }),
  async (req, res) => res.json(await tvLists.removeListForActivation({ activationId: req.valid.params.id, partnerId: req.user.partnerId,
    targetActivationId: req.valid.body.activationId, reason: req.valid.body.reason, actor: actorOf(req) })));
router.post("/devices/:id/add-list", macWriteLimiter,
  validate({ params: id, body: z.object({ configuration: configurationSchema }).strict() }),
  async (req, res) => res.json(await tvLists.addListForActivation({ activationId: req.valid.params.id, partnerId: req.user.partnerId,
    input: req.valid.body.configuration, actor: actorOf(req) })));
router.get("/devices/:id", validate({ params: id }), async (req, res) => res.json(await devices.getActivation(req.valid.params.id, scope(req))));
for (const action of ["block", "unblock", "revoke"]) {
  router.post(`/devices/:id/${action}`, validate({ params: id, body: z.object({ reason: z.string().trim().min(3).max(500).optional() }) }), async (req, res) => {
    await devices.changeActivation(req.valid.params.id, action, { reason: req.valid.body.reason, actor: actorOf(req), scope: scope(req), blockedBy: "partner" });
    res.json(await devices.getActivation(req.valid.params.id, scope(req)));
  });
}

/**
 * Dispositivos POR MAC (revendedores). O MAC só localiza a TV; quem pode agir é o usuário autenticado cujo
 * cadastro de revendedor está ativo (token). Cada chamada é auditada com a pessoa e o revendedor.
 * O MAC vai no corpo (não na URL) para não ficar em logs de acesso.
 */
const macBody = z.object({ mac: z.string().trim().min(12).max(17) });
const requireReseller = async (req, _res, next) => {
  const partner = await reseller.loadReseller(req.user.partnerId);
  reseller.assertReseller(partner);
  req.reseller = { partner };
  next();
};
const resellerCtx = (req) => ({ partner: req.reseller.partner, actor: actorOf(req) });

router.post("/mac/lookup", macLookupLimiter, requireReseller, validate({ body: macBody }), async (req, res) =>
  res.json(await reseller.lookupByMac({ ...resellerCtx(req), mac: req.valid.body.mac })));
router.post("/mac/history", macLookupLimiter, requireReseller, validate({ body: macBody }), async (req, res) =>
  res.json(await reseller.historyByMac({ ...resellerCtx(req), mac: req.valid.body.mac })));
router.post("/mac/configure", macWriteLimiter, requireReseller, validate({ body: z.object({ mac: macBody.shape.mac, configuration: configurationSchema }) }), async (req, res) =>
  res.json(await reseller.configureByMac({ ...resellerCtx(req), mac: req.valid.body.mac, input: req.valid.body.configuration })));
// Envia uma lista M3U (link) para o dispositivo. Não consome licença nem crédito.
router.post("/mac/upload-list", macWriteLimiter, requireReseller, validate({ body: z.object({ mac: macBody.shape.mac, name: z.string().trim().min(1).max(160), url: z.string().trim().min(8).max(2048) }).strict() }), async (req, res) =>
  res.json(await reseller.uploadListByMac({ ...resellerCtx(req), ...req.valid.body })));
router.post("/mac/remove-list", macWriteLimiter, requireReseller, validate({ body: z.object({ mac: macBody.shape.mac, reason: z.string().trim().min(3).max(500).optional(), activationId: z.string().uuid().optional() }) }), async (req, res) =>
  res.json(await reseller.removeListByMac({ ...resellerCtx(req), mac: req.valid.body.mac, reason: req.valid.body.reason, activationId: req.valid.body.activationId })));

/**
 * Estoque de licenças do revendedor: saldo/extrato, transferência para outro revendedor (pelo e-mail dele) e aplicação
 * ao MAC de um cliente. O revendedor vem do token; nada de partnerId do cliente.
 */
// Duração padrão: 1 mês (quando o campo é omitido).
const monthsField = z.number().int().min(1).max(120).default(1);
router.get("/stock", requireReseller, validate({ query: z.object({ ...pageQuery }) }), async (req, res) =>
  res.json(await stock.stockOf(req.user.partnerId, req.valid.query)));
router.post("/stock/recipient", stockLookupLimiter, requireReseller, validate({ body: z.object({ email: z.string().trim().email().max(200) }) }), async (req, res) =>
  res.json(await stock.lookupRecipient({ partner: req.reseller.partner, email: req.valid.body.email })));
router.post("/stock/transfer", stockWriteLimiter, requireReseller,
  validate({ body: z.object({ email: z.string().trim().email().max(200), months: monthsField, quantity: z.number().int().min(1).max(1000), note: z.string().trim().max(200).optional() }) }),
  async (req, res) => res.json(await stock.transferStock({ ...resellerCtx(req), ...req.valid.body })));
router.post("/stock/apply", stockWriteLimiter, requireReseller, validate({ body: z.object({ mac: macBody.shape.mac, months: monthsField }) }), async (req, res) =>
  res.json(await reseller.applyStockByMac({ ...resellerCtx(req), mac: req.valid.body.mac, months: req.valid.body.months })));
// Ativação por LICENÇA; plano comercial do cliente não participa desta operação.
// Somente Master principal explicitamente autorizado pode emitir e ativar sem passar pelo estoque.
router.post("/license-activation/direct", stockWriteLimiter, requireReseller,
  validate({ body: z.object({ mac: macBody.shape.mac, months: z.number().int().min(1).max(120), idempotencyKey: z.string().uuid() }).strict() }),
  async (req, res) => {
    // Verifica política de posse do dispositivo antes de criar qualquer licença.
    await reseller.lookupByMac({ ...resellerCtx(req), mac: req.valid.body.mac });
    res.status(201).set("Cache-Control", "no-store").json(await activateDirect({
      issuerType: "master", partnerId: req.user.partnerId, actor: actorOf(req), ...req.valid.body,
    }));
  });
// Ativar código de licença previamente emitido, sem debitar estoque nem criar licença adicional.
router.post("/license-activation/code", stockWriteLimiter, requireReseller,
  validate({ body: z.object({ mac: macBody.shape.mac, code: z.string().trim().min(8).max(180) }).strict() }),
  async (req, res) => {
    const actor = actorOf(req);
    const registration = await reseller.lookupByMac({ ...resellerCtx(req), mac: req.valid.body.mac });
    const result = await activateLicense({ code: req.valid.body.code, mac: req.valid.body.mac,
      installationId: registration.installationId ?? null, meta: { ip: req.ip, userAgent: "reseller-panel-license-code" } });
    clearMirrorAuth();
    await audit({ actor, action: "license.apply_code", entityType: "activation", entityId: result.activation.id,
      metadata: { mac: req.valid.body.mac, licenseId: result.activation.licenseId } });
    res.set("Cache-Control", "no-store").json({ action: result.reused ? "reuse" : "activate", licenseId: result.activation.licenseId,
      activationId: result.activation.id, expiresAt: result.expiresAt });
  });


/**
 * Licenças do revendedor: as que ele é DONO (nascidas do estoque dele). Ver, renovar com uma licença do estoque e
 * suspender/reativar a própria suspensão. Bloquear/cancelar continua só com a plataforma. O id de licença alheia dá 404.
 */
router.get("/licenses", requireReseller, validate({ query: z.object({ ...pageQuery, q: z.string().max(60).optional(), filter: z.enum(resellerLicenses.LICENSE_FILTERS).optional() }) }), async (req, res) =>
  res.json(await resellerLicenses.listOwned({ partnerId: req.user.partnerId, ...req.valid.query })));
router.get("/licenses/summary", requireReseller, async (req, res) => res.json(await resellerLicenses.summaryOf(req.user.partnerId)));
router.get("/licenses/:id", requireReseller, validate({ params: id }), async (req, res) =>
  res.json(await resellerLicenses.getOwned({ partnerId: req.user.partnerId, id: req.valid.params.id })));
router.post("/licenses/:id/renew", stockWriteLimiter, requireReseller, validate({ params: id, body: z.object({ months: monthsField }) }), async (req, res) =>
  res.json(await resellerLicenses.renewOwned({ ...resellerCtx(req), id: req.valid.params.id, months: req.valid.body.months })));
router.post("/licenses/:id/suspend", stockWriteLimiter, requireReseller, validate({ params: id, body: z.object({ reason: z.string().trim().min(3).max(500).optional() }) }), async (req, res) => {
  await resellerLicenses.suspendOwned({ ...resellerCtx(req), id: req.valid.params.id, reason: req.valid.body.reason });
  res.json(await resellerLicenses.getOwned({ partnerId: req.user.partnerId, id: req.valid.params.id }));
});
router.post("/licenses/:id/reactivate", stockWriteLimiter, requireReseller, validate({ params: id }), async (req, res) => {
  await resellerLicenses.reactivateOwned({ ...resellerCtx(req), id: req.valid.params.id });
  res.json(await resellerLicenses.getOwned({ partnerId: req.user.partnerId, id: req.valid.params.id }));
});

router.get("/codes/check", codeCheckLimiter, validate({ query: z.object({ code: z.string().max(40) }) }), async (req, res) => res.json(await partners.checkCode(req.valid.query.code)));
router.get("/codes", async (req, res) => res.json({ data: await partners.listCodes(req.user.partnerId) }));

/**
 * Servidores IPTV do próprio revendedor (autonomia: ele cadastra o servidor e cria os códigos que apontam para ele).
 * O partnerId vem do token. Só contas de revendedor mexem; as demais continuam só lendo (a plataforma cadastra).
 * Regras que o revendedor NÃO controla: o modo de entrega fica em "redirect" (o modo proxy gasta a banda da plataforma e
 * continua sendo decisão do admin) e a URL passa pela mesma proteção SSRF do painel admin. Teto de servidores por conta.
 */
// Sem quota fixa: o limite comercial é exclusivamente o recurso configurado pelo Superadmin.
router.get("/providers", async (req, res) => res.json({ data: (await listProviders(req.user.partnerId)).map((p) => ({ id: p.id, name: p.name, baseUrl: p.baseUrl, status: p.status, priority: p.priority, deliveryMode: p.deliveryMode })) }));
const providerBody = z.object({
  name: z.string().trim().min(2).max(120),
  baseUrl: z.string().trim().min(8).max(500),
  priority: z.number().int().min(0).max(1000).default(0),
  status: z.enum(["active", "disabled"]).default("active"),
});
const providerOut = (p) => ({ id: p.id, name: p.name, baseUrl: p.baseUrl, status: p.status, priority: p.priority, deliveryMode: p.deliveryMode });
const deleteRequest = z.object({
  confirmation: z.string().trim().min(1).max(160),
  reason: z.string().trim().max(400).optional(),
  replacementProviderId: z.string().uuid().nullable().optional(),
  force: z.boolean().optional(),
}).strict();
const providerParams = z.object({ providerId: z.string().uuid() });
router.post("/providers", macWriteLimiter, requireReseller, validate({ body: providerBody }), async (req, res) =>
  res.status(201).json(providerOut(await createProvider(req.user.partnerId, req.valid.body, actorOf(req), { max: (await effectiveResources(req.user.partnerId)).servers.limit }))));
router.patch("/providers/:providerId", macWriteLimiter, requireReseller, validate({ params: providerParams, body: partialInput(providerBody) }), async (req, res) =>
  res.json(providerOut(await updateProvider(req.user.partnerId, req.valid.params.providerId, req.valid.body, actorOf(req)))));
router.get("/providers/:providerId/deletion-preview",requireReseller,validate({params:providerParams}),async(req,res)=>
  res.set("Cache-Control","no-store").json(await providerDeletionPreview(req.user.partnerId,req.valid.params.providerId)));
router.delete("/providers/:providerId",macWriteLimiter,requireReseller,validate({params:providerParams,body:deleteRequest}),async(req,res)=>
  res.json(await deleteProviderOperational(req.user.partnerId,req.valid.params.providerId,req.valid.body,actorOf(req))));

// Código de ativação. Para revendedor, `licenseMonths` (duração da licença do estoque que o código consome) é obrigatório
// e o estoque precisa ter essa duração; a validação está em partners.createCode / updateCode.
const codeFields = {
  label: z.string().max(120).optional(),
  maxActivations: z.number().int().min(1).nullable().optional(),
  expiresAt: z.coerce.date().nullable().optional(),
  providerId: z.string().uuid().nullable().optional(),
  licenseMonths: z.number().int().min(1).max(120).nullable().optional(),
};
router.post("/codes", validate({ body: z.object({ code: z.string().trim().min(4).max(12).optional(), ...codeFields }) }), async (req, res) =>
  res.status(201).json(await partners.createCode(req.user.partnerId, req.valid.body, actorOf(req), { oneServerPerCode: true })));
router.patch("/codes/:id", validate({ params: id, body: z.object(codeFields).partial() }), async (req, res) =>
  res.json(await partners.updateCode(req.user.partnerId, req.valid.params.id, req.valid.body, actorOf(req), { oneServerPerCode: true })));
router.get("/codes/:id/deletion-preview",validate({params:id}),async(req,res)=>
  res.set("Cache-Control","no-store").json(await codeDeletionPreview(req.user.partnerId,req.valid.params.id)));
router.delete("/codes/:id",stockWriteLimiter,validate({params:id,body:deleteRequest}),async(req,res)=>
  res.json(await deleteCodeOperational(req.user.partnerId,req.valid.params.id,req.valid.body,actorOf(req))));
router.post("/codes/:id/revoke", validate({ params: id }), async (req, res) => {
  await partners.revokeCode(req.user.partnerId, req.valid.params.id, actorOf(req));
  res.status(204).end();
});

/**
 * Passa a licença de um cliente (vendida pelo código do revendedor) para OUTRO MAC, sem perder o tempo restante.
 * A ativação de origem vem por id e precisa ser deste revendedor (token).
 */
router.post("/licenses/transfer", stockWriteLimiter, requireReseller,
  validate({ body: z.object({ activationId: z.string().uuid(), toMac: macBody.shape.mac }) }),
  async (req, res) => res.json(await reseller.transferLicenseToMac({ ...resellerCtx(req), ...req.valid.body })));

router.get("/invoices", validate({ query: z.object({ ...pageQuery }) }), async (req, res) =>
  res.json(await listInvoices({ ...req.valid.query, partnerId: req.user.partnerId })));

export default router;
