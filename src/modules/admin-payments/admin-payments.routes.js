import { Router } from "express";
import { z } from "zod";
import { AppError } from "../../shared/errors.js";
import { actorOf } from "../../shared/audit.js";
import { validate } from "../../shared/validate.js";
import { pageQuery } from "../../shared/pagination.js";
import { pixCreateLimiter, pixReadLimiter } from "../../middleware/security.js";
import * as svc from "./admin-payments.service.js";

const id = z.object({ id: z.string().uuid() });
const status = z.enum(svc.STATUSES).optional();
const split = ({ page, pageSize, ...filters }) => [filters, { page, pageSize }];

/* Admin: /api/v1/admin/workspace/deltatv-payments. O titular vem SEMPRE da sessão. */
export const workspacePayments = Router();
workspacePayments.use((req, _res, next) => {
  if (req.user?.role !== "admin" || req.impersonator) throw new AppError(403, "ADMIN_ONLY", "Área exclusiva do Admin da rede.");
  next();
});
workspacePayments.get("/config", async (_req, res) => res.json(await svc.config()));
workspacePayments.post("/", pixCreateLimiter,
  validate({ body: z.object({ amountCents: z.number().int().min(svc.MIN_CENTS).max(svc.MAX_CENTS), note: z.string().trim().max(140).optional() }).strict() }),
  async (req, res) => res.status(201).json(await svc.create({ user: req.user, actor: actorOf(req), ...req.valid.body })));
workspacePayments.get("/", validate({ query: z.object({ ...pageQuery, status }) }), async (req, res) => {
  const [filters, page] = split(req.valid.query);
  res.json(await svc.list({ ...filters, adminId: req.user.id }, page));
});
workspacePayments.get("/movements", validate({ query: z.object(pageQuery) }), async (req, res) =>
  res.json(await svc.movements({ adminId: req.user.id }, req.valid.query)));
// A tela do QR Code consulta aqui; o provedor é consultado no máximo a cada poucos segundos.
workspacePayments.get("/:id", pixReadLimiter, validate({ params: id }), async (req, res) => res.json(await svc.getOwn(req.valid.params.id, req.user.id)));

/* Superadmin: /api/v1/admin/admin-payments */
export const superadminPayments = Router();
superadminPayments.use((req, res, next) => {
  if (req.user?.role !== "superadmin" || req.impersonator) throw new AppError(403, "SUPERADMIN_ONLY", "Consulta exclusiva do Superadmin.");
  res.set("Cache-Control", "private, no-store");
  next();
});
const filters = z.object({ ...pageQuery, status, adminId: z.string().uuid().optional(), from: z.iso.date().optional(), to: z.iso.date().optional() });
superadminPayments.get("/", validate({ query: filters }), async (req, res) => res.json(await svc.list(...split(req.valid.query), { superadmin: true })));
superadminPayments.get("/movements", validate({ query: filters.omit({ status: true }) }), async (req, res) => res.json(await svc.movements(...split(req.valid.query), { superadmin: true })));
superadminPayments.get("/by-admin", async (_req, res) => res.json({ data: await svc.byAdmin(), ...(await svc.config()) }));
superadminPayments.post("/:id/check", validate({ params: id }), async (req, res) => res.json(await svc.check(req.valid.params.id, actorOf(req))));
superadminPayments.post("/:id/resolve", validate({ params: id, body: z.object({ note: z.string().trim().min(3).max(300) }).strict() }), async (req, res) =>
  res.json(await svc.resolve(req.valid.params.id, req.valid.body, actorOf(req))));
superadminPayments.post("/:id/simulate-payment", validate({ params: id }), async (req, res) => res.json(await svc.simulate(req.valid.params.id, actorOf(req))));
