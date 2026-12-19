import { Router } from "express";
import { z } from "zod";
import { validate } from "../../shared/validate.js";
import { pageQuery } from "../../shared/pagination.js";
import { actorOf } from "../../shared/audit.js";
import { profileSensitiveLimiter } from "../../middleware/security.js";
import * as svc from "./manage.service.js";
import { noImpersonation } from "./network.routes.js";
import * as tickets from "./tickets.service.js";

const uuid = z.string().uuid();
const id = z.object({ id: uuid });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const reason = z.string().trim().min(3).max(300);
const mac = z.string().regex(/^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/);

/** Rotas de controle, iguais para Superadmin e Admin; mudam o escopo (`scopeOf`) e as permissões (`allow`). */
export function manageRouter({ scopeOf, allow, financeNetworkOf }) {
  const router = Router();
  const act = (handler) => async (req, res) => res.set("Cache-Control", "no-store").json(await handler(req, req.valid ?? {}, scopeOf(req), actorOf(req)));

  router.get("/tickets", allow("view"), validate({ query: z.object({ ...pageQuery, status: z.enum(["open", "in_progress", "resolved", "pending"]).optional() }) }),
    act((_req, { query }, scope) => tickets.listAll(scope, query)));
  router.get("/tickets/:id", allow("view"), validate({ params: id }), act((_req, { params }, scope) => tickets.detail(params.id, scope)));
  router.post("/tickets/:id", allow("manage"), validate({ params: id, body: z.object({
    status: z.enum(["open", "in_progress", "resolved"]), resolution: z.string().trim().max(2000).optional(),
  }).strict() }), act((_req, { params, body }, scope, actor) => tickets.update(params.id, body, actor, scope)));
  router.post("/tickets/:id/chat", allow("manage"), validate({ params: id }),
    act((req, { params }, scope) => { noImpersonation(req); return tickets.staffChat(params.id, scope, req.user); }));
  router.get("/finance", allow("finance"), validate({ query: z.object({ from: day, to: day, network: uuid.optional() }) }),
    act((req, { query }) => svc.finance(financeNetworkOf(req, query.network), query)));
  router.get("/legacy", allow("legacy"), act((_req, _v, scope) => svc.listLegacy(scope)));
  router.post("/legacy/import", allow("legacy"),
    validate({ body: z.object({ ids: z.array(uuid).min(1).max(500), months: z.number().int().min(0).max(36) }).strict() }),
    act((_req, { body }, scope, actor) => svc.importLegacy(body, actor, scope)));

  router.get("/accounts/:id", allow("view"), validate({ params: id }), act((_req, { params }, scope) => svc.accountDetail(params.id, scope)));
  router.get("/accounts/:id/clients", allow("view"), validate({ params: id, query: z.object({ ...pageQuery, q: z.string().trim().max(80).optional() }) }),
    act((_req, { params, query }, scope) => svc.accountClients(params.id, scope, query)));
  router.get("/accounts/:id/targets", allow("view"), validate({ params: id, query: z.object({ all: z.enum(["1"]).optional() }) }),
    act((_req, { params, query }, scope) => svc.targets(params.id, scope, query.all === "1")));
  router.patch("/accounts/:id", allow("manage"), validate({ params: id, body: z.object({
    name: z.string().trim().min(2).max(160).optional(), email: z.string().trim().email().max(200).optional(), phone: z.string().trim().max(40).optional(),
  }).strict() }), act((_req, { params, body }, scope, actor) => svc.updateAccount(params.id, body, actor, scope)));
  router.post("/accounts/:id/password", allow("sensitive"), profileSensitiveLimiter, validate({ params: id, body: z.object({ password: z.string().min(8).max(128) }).strict() }),
    act((_req, { params, body }, scope, actor) => svc.setPassword(params.id, body.password, actor, scope)));
  router.post("/accounts/:id/role", allow("manage"), validate({ params: id, body: z.object({ role: z.enum(["master", "reseller"]) }).strict() }),
    act((_req, { params, body }, scope, actor) => svc.setRole(params.id, body.role, actor, scope)));
  router.post("/accounts/:id/move", allow("manage"), validate({ params: id, body: z.object({ parentId: uuid.nullable(), networkId: uuid.optional() }).strict() }),
    act((_req, { params, body }, scope, actor) => svc.moveAccount(params.id, body, actor, scope)));
  router.post("/accounts/:id/status", allow("manage"), validate({ params: id, body: z.object({
    action: z.enum(["block", "reactivate"]), reason: reason.optional(), includeNetwork: z.boolean().default(false),
  }).strict() }), act((_req, { params, body }, scope, actor) => svc.setStatus(params.id, body, actor, scope)));
  router.post("/accounts/:id/grant-months", allow("money"), validate({ params: id, body: z.object({ months: z.number().int().min(1).max(36) }).strict() }),
    act((_req, { params, body }, scope, actor) => svc.grantMonths(params.id, body.months, actor, scope)));
  router.post("/accounts/:id/expiry", allow("money"), validate({ params: id, body: z.object({ endsAt: z.string().datetime({ offset: true }) }).strict() }),
    act((_req, { params, body }, scope, actor) => svc.setExpiry(params.id, body.endsAt, actor, scope)));
  router.post("/accounts/:id/credits", allow("money"), validate({ params: id, body: z.object({
    delta: z.number().int().min(-10_000).max(10_000).refine((v) => v !== 0), note: reason,
  }).strict() }), act((_req, { params, body }, scope, actor) => svc.adjustCredits(params.id, body, actor, scope)));
  router.post("/accounts/:id/delete", allow("sensitive"), validate({ params: id, body: z.object({
    confirmation: z.string().trim().min(1).max(160), reason: z.string().trim().min(8).max(400),
  }).strict() }), act((_req, { params, body }, scope, actor) => svc.removeAccount(params.id, body, actor, scope)));
  // Parceiro (painel do parceiro) -> conta do Revenda Pro: lista de origem, aparelhos, prévia e migração em massa.
  router.get("/partner-source", allow("legacy"), act((_req, _v, scope) => svc.listPartnerSources(scope)));
  router.get("/partner-source/:id/devices", allow("legacy"), validate({ params: id, query: z.object({ q: z.string().trim().max(60).optional(),
    page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(50) }) }),
    act((_req, { params, query }, scope) => svc.listPartnerDevices(params.id, query, scope)));
  const partnerBody = z.object({ targetId: uuid, macs: z.array(mac).max(5000).optional() }).strict();
  router.post("/partner-source/:id/preview", allow("legacy"), validate({ params: id, body: partnerBody }),
    act((_req, { params, body }, scope, actor) => svc.migrateClients(params.id, body, actor, scope, { legacy: true, dryRun: true })));
  router.post("/partner-source/:id/migrate", allow("legacy"), validate({ params: id, body: partnerBody }),
    act((_req, { params, body }, scope, actor) => svc.migrateClients(params.id, body, actor, scope, { legacy: true })));
  router.post("/accounts/:id/migrate-clients", allow("manage"),
    validate({ params: id, body: z.object({ targetId: uuid, macs: z.array(mac).max(2000).optional() }).strict() }),
    act((_req, { params, body }, scope, actor) => svc.migrateClients(params.id, body, actor, scope)));
  router.post("/accounts/:id/devices/:activationId", allow("manage"), validate({ params: z.object({ id: uuid, activationId: uuid }),
    body: z.object({ action: z.enum(["block", "unblock", "revoke"]), reason: reason.optional() }).strict() }),
    act((_req, { params, body }, scope, actor) => svc.deviceAction(params.id, params.activationId, body, actor, scope)));
  router.delete("/accounts/:id/clients/:clientId", allow("manage"), validate({ params: z.object({ id: uuid, clientId: uuid }) }),
    act((_req, { params }, scope, actor) => svc.removeClient(params.id, params.clientId, actor, scope)));
  return router;
}
