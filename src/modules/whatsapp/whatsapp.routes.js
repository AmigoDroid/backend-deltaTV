import { Router } from "express";
import { z } from "zod";
import { validate } from "../../shared/validate.js";
import { macWriteLimiter, photosLimiter } from "../../middleware/security.js";
import { actorOf } from "../../shared/audit.js";
import * as bot from "./bot.service.js";
import * as renew from "./renew.service.js";
import { requireFeature } from "../features/features.service.js";
import { clientPhotos, refreshPhotos } from "./photos.service.js";
import { listTvLinks, removeTvLinks } from "./tv-link.service.js";

const noStore = (res) => res.set("Cache-Control", "no-store");

/** Webhook público da Evolution API: o segredo na URL identifica o número. Responde na hora e trata em seguida. */
export const whatsappWebhook = Router();
whatsappWebhook.post("/:botId/:secret", (req, res) => {
  const { botId, secret } = req.params;
  if (!/^[0-9a-f-]{36}$/i.test(botId) || !/^[0-9a-f]{20,64}$/i.test(secret)) return res.status(404).end();
  res.status(200).json({ ok: true });
  bot.handleWebhook(botId, secret, req.body).catch((e) => console.warn("[whatsapp] webhook:", e.message));
});

/** Aviso do Mercado Pago sobre o Pix de uma renovação (o segredo na URL identifica a renovação; o status é conferido na API). */
export const whatsappPix = Router();
whatsappPix.post("/:id/:secret", (req, res) => {
  const { id, secret } = req.params;
  if (!/^[0-9a-f-]{36}$/i.test(id) || !/^[0-9a-f]{20,64}$/i.test(secret)) return res.status(404).end();
  res.status(200).json({ ok: true });
  renew.onPixWebhook(id, secret, req.body).catch((e) => console.warn("[whatsapp] pix:", e.message));
});

/** Painel Revenda Pro → WhatsApp (o partnerId vem sempre do token). */
export const whatsappPanel = Router();
const text = (max) => z.string().max(max).nullable().optional();
whatsappPanel.get("/", async (req, res) => noStore(res).json(await bot.overview(req.user.partnerId)));
whatsappPanel.post("/connect", async (req, res) => noStore(res).json(await bot.connect(req.user.partnerId, actorOf(req))));
whatsappPanel.get("/poll", async (req, res) => noStore(res).json(await bot.poll(req.user.partnerId)));
whatsappPanel.post("/disconnect", async (req, res) => noStore(res).json(await bot.disconnect(req.user.partnerId, actorOf(req))));
whatsappPanel.put("/settings", validate({ body: z.object({
  enabled: z.boolean().optional(), welcome: text(600), menu: text(800), install: text(1500), trial: text(1200), attendant: text(600),
  close: text(600), thanks: text(400), trialFail: text(400),
  renewPlans: text(800), renewPix: text(800), renewLink: text(800), renewPaid: text(600), renewReminder: text(600), closedHours: z.number().int().min(1).max(168).nullable().optional(),
  pauseHours: z.number().int().min(1).max(72).nullable().optional(), trialProviderId: z.string().uuid().nullable().optional(),
  photos: z.boolean().optional(),
}).strict() }), async (req, res) => noStore(res).json(await bot.saveSettings(req.user.partnerId, req.valid.body, actorOf(req))));
/* Fotos de perfil dos clientes: devolve o que já sabe e avisa quantas ainda faltam (a tela pergunta de novo) */
whatsappPanel.post("/photos", requireFeature("fotos-whatsapp"), photosLimiter, validate({ body: z.object({ clientIds: z.array(z.string().uuid()).min(1).max(50) }).strict() }), async (req, res) =>
  noStore(res).json(await clientPhotos(req.user.partnerId, req.valid.body.clientIds)));
whatsappPanel.post("/photos/refresh", requireFeature("fotos-whatsapp"), macWriteLimiter, async (req, res) => noStore(res).json(await refreshPhotos(req.user.partnerId)));
/* Links "Ativar canais na TV" enviados pelo bot */
whatsappPanel.get("/links", validate({ query: z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(50).default(10) }) }), async (req, res) =>
  noStore(res).json(await listTvLinks(req.user.partnerId, req.valid.query)));
whatsappPanel.delete("/links/over", macWriteLimiter, async (req, res) => noStore(res).json(await removeTvLinks(req.user.partnerId, {}, actorOf(req))));
whatsappPanel.delete("/links/:id", macWriteLimiter, validate({ params: z.object({ id: z.string().uuid() }) }), async (req, res) =>
  noStore(res).json(await removeTvLinks(req.user.partnerId, req.valid.params, actorOf(req))));
whatsappPanel.post("/chats/:id/resume", validate({ params: z.object({ id: z.string().uuid() }) }), async (req, res) =>
  noStore(res).json(await bot.resumeChat(req.user.partnerId, req.valid.params.id)));
whatsappPanel.post("/chats/:id/close", validate({ params: z.object({ id: z.string().uuid() }) }), async (req, res) =>
  noStore(res).json(await bot.closeChat(req.user.partnerId, req.valid.params.id)));
whatsappPanel.put("/renew", validate({ body: z.object({
  enabled: z.boolean().optional(), reminder: z.boolean().optional(), reminderDays: z.number().int().min(1).max(10).optional(),
  prices: z.object({ 1: z.number().int().min(0).max(10_000_000).optional(), 3: z.number().int().min(0).max(10_000_000).optional(),
    6: z.number().int().min(0).max(10_000_000).optional(), 12: z.number().int().min(0).max(10_000_000).optional() }).optional(),
  mpToken: z.string().trim().max(200).optional(),
  provider: z.enum(["mercadopago", "infinitepay"]).optional(), ipHandle: z.string().trim().max(61).optional(),
  ipKey: z.string().trim().max(200).optional(),
}).strict() }), async (req, res) => noStore(res).json(await bot.saveRenew(req.user.partnerId, req.valid.body, actorOf(req))));
whatsappPanel.post("/renewals/:id/line-retry", macWriteLimiter, validate({ params: z.object({ id: z.string().uuid() }) }), async (req, res) =>
  noStore(res).json(await renew.retryLineFor(req.user.partnerId, req.valid.params.id, actorOf(req))));
whatsappPanel.post("/renewals/:id/line-done", validate({ params: z.object({ id: z.string().uuid() }) }), async (req, res) =>
  noStore(res).json(await renew.markLineDone(req.user.partnerId, req.valid.params.id, actorOf(req))));
