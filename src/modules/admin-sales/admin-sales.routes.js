import { Router } from "express";
import { z } from "zod";
import { AppError } from "../../shared/errors.js";
import { actorOf } from "../../shared/audit.js";
import { validate } from "../../shared/validate.js";
import { pageQuery } from "../../shared/pagination.js";
import * as svc from "./admin-sales.service.js";

const id = z.object({ id: z.string().uuid() });
const period = { from: z.iso.date().optional(), to: z.iso.date().optional() };
const listQuery = { ...pageQuery, ...period, source: z.enum(svc.SOURCES).optional() };
const sale = {
  requestId: z.string().uuid(), amountCents: z.number().int().min(1).max(svc.MAX_SALE_CENTS), soldOn: z.iso.date(),
  customer: z.string().trim().max(160).optional(), description: z.string().trim().max(200).optional(),
};
const split = ({ page, pageSize, ...filters }) => [filters, { page, pageSize }];

/* Admin: /api/v1/admin/workspace/sales. Sempre as próprias vendas; cancelar é só do superadmin. */
export const workspaceSales = Router();
workspaceSales.use((req, _res, next) => {
  if (req.user?.role !== "admin" || req.impersonator) throw new AppError(403, "ADMIN_ONLY", "Área exclusiva do Admin da rede.");
  next();
});
workspaceSales.get("/summary", async (req, res) => res.json(await svc.summary(req.user.id)));
workspaceSales.get("/", validate({ query: z.object(listQuery) }), async (req, res) => {
  const [filters, page] = split(req.valid.query);
  res.json(await svc.list({ ...filters, adminId: req.user.id }, page));
});
workspaceSales.post("/", validate({ body: z.object(sale).strict() }), async (req, res) =>
  res.status(201).json(await svc.register({ ...req.valid.body, adminId: req.user.id }, actorOf(req))));

/* Superadmin: /api/v1/admin/admin-sales */
export const superadminSales = Router();
superadminSales.use((req, res, next) => {
  if (req.user?.role !== "superadmin" || req.impersonator) throw new AppError(403, "SUPERADMIN_ONLY", "Consulta exclusiva do Superadmin.");
  res.set("Cache-Control", "private, no-store");
  next();
});
superadminSales.get("/", validate({ query: z.object({ ...listQuery, adminId: z.string().uuid().optional() }) }), async (req, res) => res.json(await svc.list(...split(req.valid.query))));
superadminSales.get("/by-admin", validate({ query: z.object(period) }), async (req, res) => res.json({ data: await svc.byAdmin(req.valid.query) }));
superadminSales.post("/", validate({ body: z.object({ ...sale, adminId: z.string().uuid() }).strict() }), async (req, res) => res.status(201).json(await svc.register(req.valid.body, actorOf(req))));
superadminSales.post("/:id/cancel", validate({ params: id, body: z.object({ reason: z.string().trim().min(3).max(300) }).strict() }), async (req, res) =>
  res.json(await svc.cancel(req.valid.params.id, req.valid.body, actorOf(req))));
superadminSales.get("/rules/:id", validate({ params: id }), async (req, res) => res.json({ data: await svc.ruleHistory(req.valid.params.id) }));
superadminSales.put("/rules/:id", validate({ params: id, body: z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("percent"), value: z.number().int().min(1).max(10_000), from: z.iso.date().optional() }).strict(), // 1050 = 10,5%
  z.object({ kind: z.literal("fixed"), value: z.number().int().min(1).max(100_000_000), from: z.iso.date().optional() }).strict(), // centavos por venda
  z.object({ kind: z.literal("none"), value: z.literal(0).default(0), from: z.iso.date().optional() }).strict(),
]) }), async (req, res) => res.json(await svc.setRule(req.valid.params.id, req.valid.body, actorOf(req))));
