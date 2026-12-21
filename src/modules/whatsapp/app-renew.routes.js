import { Router } from "express";
import { z } from "zod";
import { validate } from "../../shared/validate.js";
import { requireDevice } from "../access/access.middleware.js";
import { clientLimiter } from "../../middleware/security.js";
import { offerFor, createAppCharge, appChargeStatus, qrPng } from "./app-renew.service.js";

/**
 * Renovação pelo app (TV). Sempre pela ativação da sessão (token do aparelho): a TV nunca escolhe revenda, cliente nem MAC.
 *   GET  /offer?launchId=…   → se deve perguntar "Deseja renovar seu pacote hoje?" e os planos
 *   POST /                   → { option } gera o pagamento (QR) do plano escolhido
 *   GET  /:id                → situação do pagamento (a TV consulta a cada poucos segundos)
 *   GET  /:id/qr.png?k=…     → imagem do QR (sem login; a chave aleatória da cobrança protege)
 */
const router = Router();
const noStore = (res) => res.set("Cache-Control", "no-store");

router.get("/:id/qr.png", async (req, res) => {
  const png = await qrPng(req.params.id, req.query.k).catch(() => null);
  if (!png) return res.status(404).end();
  res.set({ "Content-Type": "image/png", "Cache-Control": "private, max-age=600" }).send(png);
});

const device = [clientLimiter, requireDevice("device", { enforce: false })];
router.get("/offer", ...device, validate({ query: z.object({ launchId: z.string().uuid().optional() }).strict() }), async (req, res) =>
  noStore(res).json(await offerFor(req.device.activation.id, { launchId: req.valid.query.launchId })));
router.post("/", ...device, validate({ body: z.object({ option: z.number().int().min(0).max(10) }).strict() }), async (req, res) =>
  noStore(res).json(await createAppCharge(req.device.activation.id, req.valid.body.option)));
router.get("/:id", ...device, validate({ params: z.object({ id: z.string().uuid() }) }), async (req, res) =>
  noStore(res).json(await appChargeStatus(req.device.activation.id, req.valid.params.id)));

export default router;
