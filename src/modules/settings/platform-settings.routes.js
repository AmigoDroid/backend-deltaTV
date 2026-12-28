import { Router } from "express";
import { z } from "zod";
import { requirePermission } from "../../middleware/authenticate.js";
import { validate } from "../../shared/validate.js";
import { actorOf } from "../../shared/audit.js";
import { getPlatformSettings, savePlatformSettings, savePlatformSection } from "./platform-settings.service.js";
import { getTmdbStatus, saveTmdbToken, removeTmdbToken, testCurrentTmdbToken } from "./tmdb-settings.service.js";
import { geminiModels, getGeminiStatus, removeGemini, saveGemini } from "./gemini-settings.service.js";
import { apagarTextos, esquecerPausa, testarIa, usoDaIa } from "../revenda-pro/narracao-ia.js";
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
// Gemini (texto da narração): a chave também é somente escrita.
const geminiSchema = z.object({ key: z.string().trim().min(20).max(300).regex(/^[A-Za-z0-9._-]+$/, "Chave do Gemini inválida.").optional(), enabled: z.boolean(), model: z.string().regex(/^(auto|gemini-[a-z0-9.-]{3,60})$/), dailyLimit: z.number().int().min(0).max(100_000) }).strict();
const comUso = async (status) => ({ ...status, uso: await usoDaIa().catch(() => null) }); // null: falta rodar db:migrate
router.get("/gemini", async (_req, res) => noStore(res).json(await comUso(await getGeminiStatus())));
router.put("/gemini", validate({ body: geminiSchema }), async (req, res) => { const status = await saveGemini(req.valid.body, actorOf(req)); esquecerPausa(); noStore(res).json(await comUso(status)); });
router.delete("/gemini", async (req, res) => noStore(res).json(await comUso(await removeGemini(actorOf(req)))));
router.get("/gemini/models", async (_req, res) => noStore(res).json(await geminiModels()));
router.post("/gemini/test", async (_req, res) => noStore(res).json(await testarIa()));
router.delete("/gemini/textos", async (_req, res) => noStore(res).json(await apagarTextos()));
export default router;
