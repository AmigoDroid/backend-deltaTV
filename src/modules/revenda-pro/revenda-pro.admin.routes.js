import { Router } from "express";
import { z } from "zod";
import { validate } from "../../shared/validate.js";
import { pageQuery } from "../../shared/pagination.js";
import { AppError } from "../../shared/errors.js";
import { actorOf } from "../../shared/audit.js";
import { requirePermission } from "../../middleware/authenticate.js";
import { adminHasNetworkPermission } from "../admin-workspaces/permissions.js";
import { newAccountBody } from "./revenda-pro.routes.js";
import { getPanelSettings, savePanelSettings } from "./settings.service.js";
import * as svc from "./revenda-pro.service.js";
import { networkRouter, noImpersonation } from "./network.routes.js";
import { DELTATV_NETWORK } from "./network.service.js";
import { manageRouter } from "./manage.routes.js";
import * as manage from "./manage.service.js";

const id = z.object({ id: z.string().uuid() });
const pageInput = z.object({ ...pageQuery, q: z.string().max(100).optional() });
const accountsInput = pageInput.extend({ role: z.enum(["master", "reseller"]).optional() });

const noImpersonationRoute = (req, _res, next) => { noImpersonation(req); next(); };

const price = z.number().int().min(100).max(1_000_000);
const priceTiers = z.array(z.object({ min: z.number().int().min(2).max(1000), priceCents: price }).strict()).max(20)
  .refine((tiers) => new Set(tiers.map((t) => t.min)).size === tiers.length, "Há duas faixas com a mesma quantidade.")
  .transform((tiers) => [...tiers].sort((x, y) => x.min - y.min));

/* ---------- Superadmin: /api/v1/admin/revenda-pro ---------- */
export const superadminRevenda = Router();
superadminRevenda.use(requirePermission("override"), (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
superadminRevenda.get("/settings", async (_req, res) => res.json(await getPanelSettings()));
superadminRevenda.put("/settings", validate({ body: z.object({
  priceCents: z.number().int().min(100).max(1_000_000),
  masterFeeCents: z.number().int().min(100).max(1_000_000),
  priceTiers,
  trialDays: z.number().int().min(1).max(30),
  trialClientLimit: z.number().int().min(1).max(1000),
  graceDays: z.number().int().min(0).max(27),
  supportContact: z.string().trim().max(200),
}).partial().strict() }), async (req, res) => res.json(await savePanelSettings(req.valid.body, actorOf(req))));
superadminRevenda.get("/accounts", validate({ query: accountsInput }), async (req, res) => res.json(await svc.listAccounts(req.valid.query)));
superadminRevenda.post("/masters", validate({ body: newAccountBody }), async (req, res) =>
  res.status(201).json(await svc.createMaster(req.valid.body, actorOf(req))));
superadminRevenda.post("/accounts/:id/grant-months", validate({ params: id, body: z.object({ months: z.number().int().min(1).max(36) }).strict() }),
  async (req, res) => res.json(await svc.grantMonths(req.valid.params.id, req.valid.body.months, actorOf(req))));

// Preço combinado é decisão só da DeltaTV; null volta ao valor padrão do painel.
superadminRevenda.put("/accounts/:id/price", noImpersonationRoute, validate({ params: id,
  body: z.object({ priceCents: z.number().int().min(100).max(1_000_000).nullable(), feeCents: z.number().int().min(100).max(1_000_000).nullable(), priceTiers: priceTiers.nullable() })
    .partial().strict().refine((b) => Object.keys(b).length > 0, "Informe o valor.") }),
async (req, res) => res.json(await svc.setAccountPrice(req.valid.params.id, req.valid.body, actorOf(req))));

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
export const workspaceRevenda = Router();
const need = (permission) => (req, _res, next) => {
  if (!adminHasNetworkPermission(req.user, permission))
    throw new AppError(403, "NETWORK_PERMISSION_DENIED", "A DeltaTV não autorizou esta função para sua conta.");
  next();
};
workspaceRevenda.get("/accounts", need("network:resellers:read"), validate({ query: accountsInput }), async (req, res) =>
  res.json(await svc.listAccounts({ ...req.valid.query, ownerAdminId: req.networkOwnerId })));
// Admin de rede cria o Master em teste grátis; meses sem pagamento são concessão exclusiva do Superadmin.
workspaceRevenda.post("/masters", need("network:resellers:write"), validate({ body: newAccountBody }), async (req, res) => {
  if (req.valid.body.months > 0 && req.user.role !== "superadmin")
    throw new AppError(403, "DELTATV_ONLY", "Somente a DeltaTV libera meses pagos. Crie o Master em teste.");
  res.status(201).json(await svc.createMaster(req.valid.body, actorOf(req),
    { ownerAdminId: req.networkOwnerId, limits: req.user.role === "admin" ? req.user.networkLimits : {} }));
});

// Convite e pedidos seguem as permissões delegadas; dinheiro (recebimento e confirmação) é só do titular da rede.
const RULES = {
  view: ["network:resellers:read"], invite: ["network:resellers:write"], orders: ["network:billing:read"],
  payment: ["network:gateways:write", "owner"], decide: ["network:billing:write", "owner"],
};
workspaceRevenda.use(networkRouter({
  networkOf: (req) => req.networkOwnerId,
  allow: (action) => (req, _res, next) => {
    const [permission, owner] = RULES[action];
    if (owner) {
      noImpersonation(req);
      if (req.user.role !== "admin") throw new AppError(403, "ADMIN_WORKSPACE_ONLY", "Configuração reservada ao titular da rede.");
    }
    need(permission)(req, _res, next);
  },
}));

// Controle das contas: ver e administrar seguem as permissões delegadas; dinheiro, senha, exclusão e migração do painel
// antigo são só do titular da rede.
const MANAGE_RULES = {
  view: ["network:resellers:read"], manage: ["network:resellers:write"], finance: ["network:billing:read"],
  money: ["network:billing:write", "owner"], sensitive: ["network:resellers:write", "owner"], legacy: ["network:resellers:write", "owner"],
};
workspaceRevenda.use(manageRouter({
  scopeOf: (req) => req.networkOwnerId,
  financeNetworkOf: (req) => req.networkOwnerId,
  allow: (action) => (req, res, next) => {
    const [permission, owner] = MANAGE_RULES[action];
    if (owner) {
      noImpersonation(req);
      if (req.user.role !== "admin") throw new AppError(403, "ADMIN_WORKSPACE_ONLY", "Operação reservada ao titular da rede.");
    }
    need(permission)(req, res, next);
  },
}));
