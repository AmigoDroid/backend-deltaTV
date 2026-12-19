import { Router } from "express";
import { z } from "zod";
import { AppError } from "../../shared/errors.js";
import { validate } from "../../shared/validate.js";
import { actorOf } from "../../shared/audit.js";
import * as svc from "./store.service.js";
import * as storage from "./store.storage.js";

/**
 * Loja Delta TV
 *   publicRouter  /api/v1/store            lista e detalhe dos apps publicados (sem login; CORS só para a loja)
 *   adminRouter   /api/v1/admin/store      Superadmin: cadastra, envia arquivos, publica
 *   imageRouter   /loja-arquivos/:arquivo  ícones e capturas (cache longo)
 *   fileRouter    /loja-dl/:id/:nome       pacote do app (conta o download)
 */
const PLATFORM_IDS = Object.keys(storage.PLATFORMS);
const id = z.object({ id: z.string().uuid() });
const fileName = z.string().refine(storage.isStoreName, "Arquivo inválido.");
const optional = (s) => z.union([z.literal(""), s]).nullable().optional();
const http = z.string().trim().max(2048).refine((v) => { try { return ["http:", "https:"].includes(new URL(v).protocol); } catch { return false; } }, "Informe um link que comece com http:// ou https://.");
const fields = {
  name: z.string().trim().min(1).max(80),
  platform: z.enum(PLATFORM_IDS),
  slug: optional(z.string().trim().max(80)),
  version: optional(z.string().trim().max(40)),
  summary: optional(z.string().trim().max(160)),
  description: optional(z.string().trim().max(8000)),
  changelog: optional(z.string().trim().max(4000)),
  requirements: optional(z.string().trim().max(160)),
  icon: fileName.nullable().optional(),
  screenshots: z.array(fileName).max(12).optional(),
  packageFile: fileName.nullable().optional(),
  externalUrl: optional(http),
  downloaderCode: optional(z.string().trim().regex(/^\d{1,20}$/, "O código do Downloader deve ter apenas números.")),
  published: z.boolean().optional(),
  featured: z.boolean().optional(),
  showInPanels: z.boolean().optional(),
  sortOrder: z.number().int().min(-1000).max(1000).optional(),
};
const createBody = z.object(fields);
const patchBody = z.object(fields).partial().refine((b) => Object.keys(b).length > 0, "Nada para alterar.");
const uploadQuery = z.object({ type: z.enum(["icon", "screenshot", "package"]), filename: z.string().trim().min(1).max(200) });

/* ---------------------------------------------------------------- público */
export const publicRouter = Router();
publicRouter.use((_req, res, next) => { res.set("Cache-Control", "public, max-age=30"); next(); });
publicRouter.get("/apps", async (_req, res) => res.json(await svc.publicList()));
publicRouter.get("/apps/:slug", validate({ params: z.object({ slug: z.string().trim().min(1).max(80) }) }), async (req, res) => res.json(await svc.publicGet(req.valid.params.slug)));

export const imageRouter = Router();
imageRouter.get("/:name", storage.serveImage);
export const fileRouter = Router();
fileRouter.get(["/:id", "/:id/:name"], (req, res, next) => svc.download(req, res, next).catch(next));

/* ---------------------------------------------------------------- Superadmin */
export const adminRouter = Router();
adminRouter.use((req, res, next) => {
  if (req.user?.role !== "superadmin") return next(new AppError(403, "DELTATV_ONLY", "A Loja Delta TV é gerenciada só pelo Superadmin."));
  res.set("Cache-Control", "no-store"); next();
});
adminRouter.get("/", async (_req, res) => res.json(await svc.adminList()));
// Envio de arquivo: corpo cru (application/octet-stream), tipo e nome na query. Sem multipart.
adminRouter.post("/upload", validate({ query: uploadQuery }), async (req, res) => {
  if (!req.is("application/octet-stream")) throw new AppError(415, "UNSUPPORTED_MEDIA_TYPE", "Envie o arquivo como application/octet-stream.");
  try { res.status(201).json(await svc.upload(req, req.valid.query, actorOf(req))); }
  catch (e) { res.set("Connection", "close"); throw e; }
});
adminRouter.delete("/upload/:name", validate({ params: z.object({ name: fileName }) }), async (req, res) => { await svc.discard(req.valid.params.name); res.status(204).end(); });
adminRouter.post("/", validate({ body: createBody }), async (req, res) => res.status(201).json(await svc.create(req.valid.body, actorOf(req))));
adminRouter.patch("/:id", validate({ params: id, body: patchBody }), async (req, res) => res.json(await svc.update(req.valid.params.id, req.valid.body, actorOf(req))));
adminRouter.delete("/:id", validate({ params: id }), async (req, res) => { await svc.destroy(req.valid.params.id, actorOf(req)); res.status(204).end(); });
