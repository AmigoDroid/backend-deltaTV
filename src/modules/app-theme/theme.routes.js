import express, { Router } from "express";
import { z } from "zod";
import { validate } from "../../shared/validate.js";
import { actorOf } from "../../shared/audit.js";
import { AppError } from "../../shared/errors.js";
import { stockWriteLimiter } from "../../middleware/security.js";
import { themeBody } from "./theme.schema.js";
import { MAX_BYTES, serveThemeImage } from "./theme.storage.js";
import * as svc from "./theme.service.js";

/** Imagens do tema, públicas: /api/v1/app-theme/files/:name (as TVs baixam sem login). */
export const themeFiles = Router();
themeFiles.get("/:name", serveThemeImage);

/** "Personalizar Sistema" no painel: /api/v1/revenda-pro/app-theme. A conta vem sempre do token. */
export const themePanel = Router();
themePanel.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
themePanel.get("/", async (req, res) => res.json(await svc.themeSettings(req.user.partnerId)));
themePanel.put("/", stockWriteLimiter, validate({ body: themeBody }), async (req, res) => res.json(await svc.saveTheme(req.user.partnerId, req.valid.body, actorOf(req))));
themePanel.delete("/", stockWriteLimiter, async (req, res) => res.json(await svc.resetTheme(req.user.partnerId, actorOf(req))));
themePanel.post("/restore", stockWriteLimiter, async (req, res) => res.json(await svc.restoreTheme(req.user.partnerId, actorOf(req))));
// Imagem: corpo cru (application/octet-stream), sem multipart.
themePanel.post("/images/:kind", stockWriteLimiter, validate({ params: z.object({ kind: z.enum(["logo", "background"]) }) }),
  (req, res, next) => express.raw({ type: "application/octet-stream", limit: MAX_BYTES })(req, res, (err) =>
    next(err?.type === "entity.too.large" ? new AppError(413, "FILE_TOO_LARGE", "A imagem passa do limite de 2 MB.") : err)),
  async (req, res) => res.status(201).json(await svc.uploadThemeImage(req.user.partnerId, req.valid.params.kind, req.body, actorOf(req))));
