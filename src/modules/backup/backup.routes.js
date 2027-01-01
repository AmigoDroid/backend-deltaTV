import express, { Router } from "express";
import { z } from "zod";
import { actorOf } from "../../shared/audit.js";
import { AppError } from "../../shared/errors.js";
import { validate } from "../../shared/validate.js";
import * as svc from "./backup.service.js";

/** Painel do admin. Só o superadmin, e nunca durante uma impersonação: o arquivo tem o sistema inteiro. */
export const backupRoutes = Router();
backupRoutes.use((req, res, next) => {
  if (req.user?.role !== "superadmin" || req.impersonator) throw new AppError(403, "FORBIDDEN", "Área exclusiva do superadmin.");
  res.set("Cache-Control", "no-store"); next();
});
const account = z.string().min(1).max(200); const hex = z.string().regex(/^[a-f0-9]{32}$/); const named = z.object({ name: z.string().max(80) });
backupRoutes.get("/", async (_req, res) => res.json(await svc.overview()));
backupRoutes.get("/job", (_req, res) => res.json({ job: svc.currentJob() }));
backupRoutes.put("/config", validate({ body: z.object({ password: z.string().min(10, "A senha do backup precisa de pelo menos 10 caracteres.").max(200).optional(), auto: z.boolean().optional(), mail: z.boolean().optional(), accountPassword: account }).strict() }), async (req, res) => res.json(await svc.saveConfig(req.valid.body, actorOf(req))));
backupRoutes.post("/run", validate({ body: z.object({ packages: z.boolean().default(false) }).strict() }), async (req, res) => res.status(202).json({ job: await svc.startBackup(req.valid.body, actorOf(req)) }));
backupRoutes.post("/files/:name/link", validate({ params: named }), async (req, res) => res.json(await svc.makeLink(req.valid.params.name, actorOf(req))));
backupRoutes.post("/files/:name/send/:way", validate({ params: named.extend({ way: z.enum(["mail", "drive"]) }) }), async (req, res) => res.status(202).json({ job: await svc.startSend(req.valid.params.name, req.valid.params.way) }));
backupRoutes.get("/drive", async (_req, res) => res.json(await svc.driveCode()));
backupRoutes.post("/drive/check", async (_req, res) => res.json(await svc.checkDrive()));
backupRoutes.put("/drive", validate({ body: z.object({ url: z.string().trim().max(400).nullable(), accountPassword: account }).strict() }), async (req, res) => res.json(await svc.saveDrive(req.valid.body, actorOf(req))));
backupRoutes.post("/files/:name/delete", validate({ params: named, body: z.object({ accountPassword: account }).strict() }), async (req, res) => { await svc.removeFile(req.valid.params.name, req.valid.body.accountPassword, actorOf(req)); res.json(await svc.overview()); });
backupRoutes.post("/files/:name/check", validate({ params: named, body: z.object({ password: z.string().max(200).default("") }).strict() }), async (req, res) => res.status(202).json({ job: await svc.startCheck(req.valid.params.name, req.valid.body.password) }));
backupRoutes.post("/restore", validate({ body: z.object({ checkId: hex, accountPassword: account, confirmation: z.literal("RESTAURAR"), test: z.boolean() }).strict() }), async (req, res) => res.status(202).json(await svc.startRestore(req.valid.body, actorOf(req))));
backupRoutes.post("/automation", validate({ body: z.object({ accountPassword: account }).strict() }), async (req, res) => res.json(await svc.enableAutomation(req.valid.body.accountPassword, actorOf(req))));
backupRoutes.post("/uploads", validate({ body: z.object({ size: z.number().int().min(64) }).strict() }), async (req, res) => res.status(201).json(await svc.beginUpload(req.valid.body)));
backupRoutes.put("/uploads/:id", validate({ params: z.object({ id: hex }), query: z.object({ offset: z.coerce.number().int().min(0) }) }), express.raw({ type: "application/octet-stream", limit: svc.PIECE + 1024 }), async (req, res) => {
  if (!Buffer.isBuffer(req.body)) throw new AppError(415, "UNSUPPORTED_MEDIA_TYPE", "Envie o arquivo como application/octet-stream.");
  res.json(await svc.addPiece(req.valid.params.id, req.valid.query.offset, req.body));
});
backupRoutes.post("/uploads/:id/end", validate({ params: z.object({ id: hex }) }), async (req, res) => res.json(await svc.endUpload(req.valid.params.id, actorOf(req))));

/** Sem login, cada um com a própria prova: o link curto do download e o tíquete de quem começou a restauração. */
export const backupPublic = Router();
backupPublic.get("/backup-download/:token", (req, res, next) => {
  const l = svc.fileOfLink(req.params.token); if (!l) return next(new AppError(404, "LINK_EXPIRED", "Este link venceu. Volte ao painel e toque em Baixar de novo."));
  return res.download(l.file, l.name, { headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Type": "application/octet-stream" }, dotfiles: "allow" }, (e) => { if (e && !res.headersSent) next(e); });
});
backupPublic.get("/backup-status/:ticket", (req, res, next) => { const s = svc.restoreStatus(req.params.ticket); return s ? res.set("Cache-Control", "no-store").json(s) : next(new AppError(404, "NOT_FOUND", "Restauração não encontrada.")); });
/** Com o banco sendo trocado, ninguém grava nem lê: resposta clara em vez de erro de conexão. */
export const restoreGate = (_req, res, next) => (svc.isRestoring() ? res.set("Retry-After", "30").status(503).json({ code: "RESTORING", message: "O servidor está sendo restaurado. Volte em instantes." }) : next());
