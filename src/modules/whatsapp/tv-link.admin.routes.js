import { Router } from "express";
import { z } from "zod";
import { requirePermission } from "../../middleware/authenticate.js";
import { actorOf } from "../../shared/audit.js";
import { validate } from "../../shared/validate.js";
import { listUsedLinks, purgeUsedLinks } from "./tv-link.service.js";

/** Lixeira do admin → Links de ativação: os que os clientes já usaram (todas as revendas). */
const router = Router();
const own = requirePermission("override"); const noStore = (res) => res.set("Cache-Control", "no-store");
router.get("/", own, validate({ query: z.object({ q: z.string().trim().max(80).default(""), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) }) }),
  async (req, res) => noStore(res).json(await listUsedLinks(req.valid.query)));
router.delete("/", own, validate({ body: z.object({ confirm: z.literal(true) }).strict() }), async (req, res) => noStore(res).json(await purgeUsedLinks({}, actorOf(req))));
router.delete("/:id", own, validate({ params: z.object({ id: z.string().uuid() }) }), async (req, res) => noStore(res).json(await purgeUsedLinks(req.valid.params, actorOf(req))));
export default router;
