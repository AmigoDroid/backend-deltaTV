import { Router } from "express";
import { z } from "zod";
import { AppError, notFound } from "../../shared/errors.js";
import { validate } from "../../shared/validate.js";
import { pageQuery } from "../../shared/pagination.js";
import * as svc from "./finance-report.service.js";

const period = { from: z.iso.date(), to: z.iso.date() };
const ordered = (s) => s.refine((v) => !v.from || !v.to || v.from <= v.to, { message: "A data inicial precisa vir antes da final.", path: ["to"] });
const text = z.string().trim().max(80).optional();
const filters = { from: period.from.optional(), to: period.to.optional(), flow: z.enum(svc.FLOWS).optional(), category: z.string().regex(/^[a-z_]{2,20}$/).optional(), method: z.string().max(30).optional(),
  status: z.enum(["paid", "refunded"]).optional(), payer: z.string().max(200).optional(), q: text };
const EXPORT_MAX = 20_000;

/** As mesmas consultas para os dois lados. `scope` devolve de quem é a visão: o Admin, ou nulo para a DeltaTV. */
function reports(router, scope, extra = {}) {
  router.get("/overview", validate({ query: ordered(z.object({ ...period, ...extra })) }), async (req, res) => res.json(await svc.overview(scope(req), req.valid.query)));
  router.get("/months", validate({ query: z.object(extra) }), async (req, res) => res.json({ data: await svc.monthly(scope(req)) }));
  router.get("/entries", validate({ query: ordered(z.object({ ...pageQuery, ...filters, ...extra })) }), async (req, res) => { const { adminId: _, ...q } = req.valid.query; res.json(await svc.entries(scope(req), q)); });
  router.get("/export", validate({ query: ordered(z.object({ ...filters, ...extra })) }), async (req, res) => {
    const { adminId: _, ...q } = req.valid.query; const out = await svc.entries(scope(req), { ...q, page: 1, pageSize: EXPORT_MAX });
    res.json({ data: out.data, total: out.meta.total, truncated: out.meta.total > EXPORT_MAX });
  });
  router.get("/payers", validate({ query: ordered(z.object({ ...pageQuery, ...filters, ...extra })) }), async (req, res) => { const { adminId: _, ...q } = req.valid.query; res.json(await svc.payers(scope(req), q)); });
  router.get("/payer", validate({ query: z.object({ key: z.string().min(3).max(200), ...extra }) }), async (req, res) => {
    const found = await svc.payer(scope(req), req.valid.query.key); if (!found) throw notFound("Pagador"); res.json(found);
  });
  router.get("/credits", validate({ query: ordered(z.object({ ...pageQuery, ...period, q: text, ...extra })) }), async (req, res) => { const { adminId: _, ...q } = req.valid.query; res.json(await svc.credits(scope(req), q)); });
  return router;
}
const guard = (role, code, message) => (req, res, next) => {
  if (req.user?.role !== role || req.impersonator) throw new AppError(403, code, message);
  res.set("Cache-Control", "private, no-store"); next();
};

/* Admin: /api/v1/admin/workspace/balance. A rede vem sempre do login. */
export const workspaceBalance = reports(Router().use(guard("admin", "ADMIN_ONLY", "Área exclusiva do Admin da rede.")), (req) => req.user.id);

/* Superadmin: /api/v1/admin/balance. Com ?adminId= vê exatamente o que aquele Admin vê. */
export const superadminBalance = Router().use(guard("superadmin", "SUPERADMIN_ONLY", "Consulta exclusiva do Superadmin."));
superadminBalance.get("/admins", validate({ query: ordered(z.object(period)) }), async (req, res) => res.json({ data: await svc.admins(req.valid.query) }));
reports(superadminBalance, (req) => req.valid.query.adminId ?? null, { adminId: z.string().uuid().optional() });
