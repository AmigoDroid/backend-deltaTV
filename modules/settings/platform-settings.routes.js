import { Router } from "express";
import { z } from "zod";
import { requirePermission } from "../../middleware/authenticate.js";
import { validate } from "../../shared/validate.js";
import { actorOf } from "../../shared/audit.js";
import { getPlatformSettings, savePlatformSettings, savePlatformSection } from "./platform-settings.service.js";
import { getTmdbStatus, saveTmdbToken, removeTmdbToken, testCurrentTmdbToken } from "./tmdb-settings.service.js";
const mode = z.enum(["proxy", "redirect"]);
const schema = z.object({ trial: z.object({ enabled: z.boolean(), days: z.number().int().min(1).max(365) }).strict(), web: z.object({ autoHttps: z.boolean(), deliveryModes: z.object({ api: mode, live: mode, movie: mode, series: mode }).strict() }).strict() }).strict();
const router = Router();
router.use(requirePermission("override"));
router.get("/", async (_req, res) => res.set("Cache-Control", "no-store").json(await getPlatformSettings()));
router.put("/", validate({ body: schema }), async (req, res) => res.json(await savePlatformSettings(req.valid.body, actorOf(req))));
for (const section of ["trial", "web"]) router.put(`/${section}`, validate({ body: schema.shape[section] }), async (req,res) =>
  res.json(await savePlatformSection(section, req.valid.body, actorOf(req))));
// Chave TMDB: somente escrita. Nenhuma resposta devolve o valor salvo.
const tmdbSchema = z.object({ token: z.string().trim().min(32).max(1000).regex(/^[A-Za-z0-9._-]+$/, "Chave TMDB inválida.") }).strict();
const noStore = (res) => res.set("Cache-Control", "no-store");
router.get("/tmdb", async (_req, res) => noStore(res).json(await getTmdbStatus()));
router.put("/tmdb", validate({ body: tmdbSchema }), async (req, res) => noStore(res).json(await saveTmdbToken(req.valid.body.token, actorOf(req))));
router.delete("/tmdb", async (req, res) => noStore(res).json(await removeTmdbToken(actorOf(req))));
router.post("/tmdb/test", async (_req, res) => noStore(res).json(await testCurrentTmdbToken()));
export default router;
