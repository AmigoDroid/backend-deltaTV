import { Router } from "express";
import { z } from "zod";
import { validate } from "../../shared/validate.js";
import { pageQuery } from "../../shared/pagination.js";
import { AppError } from "../../shared/errors.js";
import { actorOf } from "../../shared/audit.js";
import { requirePermission } from "../../middleware/authenticate.js";
import { newAccountBody } from "./revenda-pro.routes.js";
import { getPanelSettings, savePanelSettings } from "./settings.service.js";
import * as svc from "./revenda-pro.service.js";
import { networkRouter, noImpersonation } from "./network.routes.js";
import { DELTATV_NETWORK } from "./network.service.js";
import { cleanupSettings, previewCleanup, runCleanup, saveCleanup } from "./cleanup.service.js";
import { FEATURE_STATES, betaSettings, setBeta, setFeature } from "../features/features.service.js";
import { extraSettings, releaseExtra, saveExtra } from "./extra-panel.service.js";
import { SORTS, STATES, photosOf, summaryOf } from "./network-stats.service.js";
import { manageRouter } from "./manage.routes.js";
import * as manage from "./manage.service.js";
import { getNetworkAppRenew, setNetworkAppRenew } from "../whatsapp/app-renew.service.js";

const id = z.object({ id: z.string().uuid() });
const pageInput = z.object({ ...pageQuery, q: z.string().max(100).optional() });
const accountsInput = pageInput.extend({ role: z.enum(["master", "reseller"]).optional(), state: z.enum(STATES).optional(), sort: z.enum(SORTS).optional(),
  parent: z.union([z.literal("top"), z.string().uuid()]).optional() });
const photosBody = z.object({ ids: z.array(z.string().uuid()).min(1).max(50) }).strict();
// Só o Superadmin escolhe a rede; o Admin já vê apenas a dele.
const networkInput = { network: z.string().uuid().optional() };
const ownerOf = (network) => (network === undefined ? undefined : network === DELTATV_NETWORK ? null : network);

const noImpersonationRoute = (req, _res, next) => { noImpersonation(req); next(); };

const price = z.number().int().min(100).max(1_000_000);
const priceTiers = z.array(z.object({ min: z.number().int().min(2).max(1000), priceCents: price }).strict()).max(20)
  .refine((tiers) => new Set(tiers.map((t) => t.min)).size === tiers.length, "Há duas faixas com a mesma quantidade.")
  .transform((tiers) => [...tiers].sort((x, y) => x.min - y.min));

const settingsBody = z.object({
  priceCents: price, masterFeeCents: price, priceTiers,
  stepMode: z.enum(["off", "fixed", "percent"]), stepValue: z.number().int().min(0).max(1_000_000),
  maxPriceCents: price.nullable(), resellerPricing: z.boolean(),
  minCredits: z.number().int().min(1).max(1000),
  trialDays: z.number().int().min(1).max(30),
  trialClientLimit: z.number().int().min(1).max(1000),
  graceDays: z.number().int().min(0).max(27),
  supportContact: z.string().trim().max(200),
}).partial().strict();
// Renovação pelo app na rede de um Master principal (vale para a árvore toda). Valor por conta em centavos.
const appRenewBody = z.object({ enabled: z.boolean(), feeCents: z.number().int().min(0).max(100_000).optional() }).strict();
const priceBody = z.object({ priceCents: price.nullable(), feeCents: price.nullable(), priceTiers: priceTiers.nullable() })
  .partial().strict().refine((b) => Object.keys(b).length > 0, "Informe o valor.");

// Quem pode mudar o próprio lucro (null = regra da rede) e a regra de degraus da árvore de um Master do topo (null = a da rede).
const networkPriceBody = z.object({ canPrice: z.boolean().nullable(), resetMarkup: z.boolean(),
  rule: z.object({ mode: z.enum(["off", "fixed", "percent"]), value: z.number().int().min(0).max(1_000_000), maxCents: price.nullable() }).strict().nullable(),
}).partial().strict().refine((b) => Object.keys(b).length > 0, "Informe o que mudar.");

// Limpeza automática das revendas vencidas. Dias null = esse tipo de conta não é apagado.
const cleanupDays = z.number().int().min(1).max(730).nullable();
const cleanupBody = z.object({ enabled: z.boolean(), everyDays: z.number().int().min(1).max(365), trialDays: cleanupDays, paidDays: cleanupDays, wipe: z.boolean() }).strict();
const cleanupQuery = z.object({ trialDays: z.coerce.number().int().min(1).max(730).optional(), paidDays: z.coerce.number().int().min(1).max(730).optional() });
/** As mesmas rotas para a rede DeltaTV e para a rede do Admin; muda de quem é a rede e quem pode mexer. */
const cleanupRoutes = (router, ownerOfReq, allow) => {
  router.get("/cleanup", async (req, res) => res.json(await cleanupSettings(ownerOfReq(req))));
  router.get("/cleanup/preview", validate({ query: cleanupQuery }), async (req, res) => res.json(await previewCleanup(ownerOfReq(req), req.valid.query)));
  router.put("/cleanup", validate({ body: cleanupBody }), async (req, res) => { allow(req); res.json(await saveCleanup(ownerOfReq(req), req.valid.body, actorOf(req))); });
  router.post("/cleanup/run", validate({ body: z.object({ confirm: z.literal("APAGAR") }).strict() }), async (req, res) => {
    allow(req);
    const result = await runCleanup(ownerOfReq(req), { actor: actorOf(req), manual: true });
    res.json({ ...result, settings: await cleanupSettings(ownerOfReq(req)) });
  });
};

// Painel IPTV extra: valor e dia de vencimento de cada rede. priceCents null = ninguém adiciona o segundo painel.
const extraBody = z.object({ priceCents: price.nullable(), dueDay: z.number().int().min(1).max(28), graceDays: z.number().int().min(0).max(15) }).strict();
const extraRoutes = (router, ownerOfReq, allow) => {
  router.get("/extra-panels", async (req, res) => res.json(await extraSettings(ownerOfReq(req))));
  router.put("/extra-panels", validate({ body: extraBody }), async (req, res) => { allow(req); res.json(await saveExtra(ownerOfReq(req), req.valid.body, actorOf(req))); });
  router.post("/extra-panels/:id/release", validate({ params: id, body: z.object({ months: z.number().int().min(1).max(12) }).strict() }), async (req, res) => {
    allow(req);
    res.json(await releaseExtra(ownerOfReq(req), req.valid.params.id, req.valid.body.months, actorOf(req)));
  });
};

/* ---------- Superadmin: /api/v1/admin/revenda-pro ---------- */
export const superadminRevenda = Router();
superadminRevenda.use(requirePermission("override"), (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
superadminRevenda.get("/settings", async (_req, res) => res.json(await getPanelSettings(null)));
superadminRevenda.put("/settings", validate({ body: settingsBody }), async (req, res) => res.json(await savePanelSettings(req.valid.body, actorOf(req))));
cleanupRoutes(superadminRevenda, () => null, noImpersonation);
extraRoutes(superadminRevenda, () => null, noImpersonation);
// Usuários beta e novidades: só a DeltaTV, para contas de qualquer rede.
superadminRevenda.get("/beta", async (_req, res) => res.json(await betaSettings()));
superadminRevenda.put("/beta/accounts/:id", noImpersonationRoute, validate({ params: id, body: z.object({ enabled: z.boolean() }).strict() }), async (req, res) => res.json(await setBeta(req.valid.params.id, req.valid.body.enabled, actorOf(req))));
superadminRevenda.put("/beta/features/:key", noImpersonationRoute, validate({ params: z.object({ key: z.string().regex(/^[a-z0-9-]{2,60}$/) }), body: z.object({ state: z.enum(FEATURE_STATES), notify: z.boolean().optional() }).strict() }),
  async (req, res) => res.json(await setFeature(req.valid.params.key, req.valid.body, actorOf(req))));
superadminRevenda.get("/accounts", validate({ query: accountsInput.extend(networkInput) }), async (req, res) => {
  const { network, ...query } = req.valid.query;
  res.json(await svc.listAccounts({ ...query, ownerAdminId: ownerOf(network) }));
});
superadminRevenda.post("/photos", validate({ body: photosBody }), async (req, res) => res.json(await photosOf([...new Set(req.valid.body.ids)])));
superadminRevenda.get("/summary", validate({ query: z.object(networkInput) }), async (req, res) => res.json(await summaryOf(ownerOf(req.valid.query.network))));
superadminRevenda.post("/masters", validate({ body: newAccountBody }), async (req, res) =>
  res.status(201).json(await svc.createMaster(req.valid.body, actorOf(req))));

// "Minha conta": sem mensalidade nem créditos, e a rede dela paga pela DeltaTV.
superadminRevenda.put("/accounts/:id/house", noImpersonationRoute, validate({ params: id, body: z.object({ enabled: z.boolean() }).strict() }),
  async (req, res) => res.json(await svc.setHouseAccount(req.valid.params.id, req.valid.body.enabled, actorOf(req))));

// Preço combinado com uma conta; null volta ao valor padrão da rede dela.
superadminRevenda.put("/accounts/:id/price", noImpersonationRoute, validate({ params: id, body: priceBody }),
  async (req, res) => res.json(await svc.setAccountPrice(req.valid.params.id, req.valid.body, actorOf(req))));

superadminRevenda.put("/accounts/:id/network-price", noImpersonationRoute, validate({ params: id, body: networkPriceBody }),
  async (req, res) => res.json(await svc.setNetworkPrice(req.valid.params.id, req.valid.body, actorOf(req))));

superadminRevenda.get("/accounts/:id/app-renew", validate({ params: id }), async (req, res) => res.json(await getNetworkAppRenew(req.valid.params.id)));
superadminRevenda.put("/accounts/:id/app-renew", noImpersonationRoute, validate({ params: id, body: appRenewBody }),
  async (req, res) => res.json(await setNetworkAppRenew(req.valid.params.id, req.valid.body, actorOf(req))));

superadminRevenda.use(networkRouter({
  networkOf: () => DELTATV_NETWORK,
  allow: (action) => (req, _res, next) => { if (action === "payment" || action === "decide") noImpersonation(req); next(); },
}));

superadminRevenda.get("/networks", async (_req, res) => res.json(await manage.networks()));
superadminRevenda.use(manageRouter({
  scopeOf: () => undefined,
  financeNetworkOf: (_req, chosen) => chosen ?? DELTATV_NETWORK,
  allow: (action) => (req, _res, next) => { if (action === "money" || action === "sensitive") noImpersonation(req); next(); },
}));

/* ---------- Admin de rede: /api/v1/admin/workspace/revenda-pro (montado depois do escopo do workspace) ---------- */
/**
 * O Admin tem no Revenda Pro as mesmas funções da DeltaTV, sempre limitado à própria rede (o escopo vem do workspace).
 * Recebimento, dinheiro, senha e exclusão são só do titular (nunca por impersonação).
 */
export const workspaceRevenda = Router();
const titular = (req) => {
  noImpersonation(req);
  if (req.user.role !== "admin") throw new AppError(403, "ADMIN_WORKSPACE_ONLY", "Operação reservada ao titular da rede.");
};
const ownNetwork = (req) => {
  if (!req.networkOwnerId) throw new AppError(422, "ADMIN_TARGET_REQUIRED", "Na rede DeltaTV use a área do Superadmin.");
  return req.networkOwnerId;
};
workspaceRevenda.get("/settings", async (req, res) => res.json(await getPanelSettings(ownNetwork(req))));
workspaceRevenda.put("/settings", validate({ body: settingsBody }), async (req, res) => {
  titular(req);
  res.json(await savePanelSettings(req.valid.body, actorOf(req), ownNetwork(req)));
});
cleanupRoutes(workspaceRevenda, ownNetwork, titular);
extraRoutes(workspaceRevenda, ownNetwork, titular);
workspaceRevenda.get("/accounts", validate({ query: accountsInput }), async (req, res) =>
  res.json(await svc.listAccounts({ ...req.valid.query, ownerAdminId: req.networkOwnerId })));
workspaceRevenda.post("/photos", validate({ body: photosBody }), async (req, res) => res.set("Cache-Control", "private, no-store").json(await photosOf([...new Set(req.valid.body.ids)], ownNetwork(req))));
workspaceRevenda.get("/summary", async (req, res) => res.json(await summaryOf(ownNetwork(req))));
workspaceRevenda.post("/masters", validate({ body: newAccountBody }), async (req, res) => {
  if (req.valid.body.months > 0) titular(req);
  res.status(201).json(await svc.createMaster(req.valid.body, actorOf(req),
    { ownerAdminId: req.networkOwnerId, limits: req.user.role === "admin" ? req.user.networkLimits : {} }));
});
workspaceRevenda.put("/accounts/:id/house", validate({ params: id, body: z.object({ enabled: z.boolean() }).strict() }), async (req, res) => {
  titular(req);
  res.json(await svc.setHouseAccount(req.valid.params.id, req.valid.body.enabled, actorOf(req), ownNetwork(req)));
});
workspaceRevenda.put("/accounts/:id/price", validate({ params: id, body: priceBody }), async (req, res) => {
  titular(req);
  res.json(await svc.setAccountPrice(req.valid.params.id, req.valid.body, actorOf(req), ownNetwork(req)));
});

workspaceRevenda.put("/accounts/:id/network-price", validate({ params: id, body: networkPriceBody }), async (req, res) => {
  titular(req);
  res.json(await svc.setNetworkPrice(req.valid.params.id, req.valid.body, actorOf(req), ownNetwork(req)));
});

workspaceRevenda.get("/accounts/:id/app-renew", validate({ params: id }), async (req, res) =>
  res.json(await getNetworkAppRenew(req.valid.params.id, ownNetwork(req))));
workspaceRevenda.put("/accounts/:id/app-renew", validate({ params: id, body: appRenewBody }), async (req, res) => {
  titular(req);
  res.json(await setNetworkAppRenew(req.valid.params.id, req.valid.body, actorOf(req), ownNetwork(req)));
});

workspaceRevenda.use(networkRouter({
  networkOf: (req) => req.networkOwnerId,
  allow: (action) => (req, _res, next) => { if (action === "payment" || action === "decide") titular(req); next(); },
}));
workspaceRevenda.use(manageRouter({
  scopeOf: (req) => req.networkOwnerId,
  financeNetworkOf: (req) => req.networkOwnerId,
  allow: (action) => (req, _res, next) => { if (["money", "sensitive", "legacy"].includes(action)) titular(req); next(); },
}));
