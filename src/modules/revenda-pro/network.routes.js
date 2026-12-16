import { Router } from "express";
import { z } from "zod";
import { validate } from "../../shared/validate.js";
import { pageQuery } from "../../shared/pagination.js";
import { AppError } from "../../shared/errors.js";
import { actorOf } from "../../shared/audit.js";
import { webhookLimiter, profileSensitiveLimiter } from "../../middleware/security.js";
import { KEY_TYPES } from "../distribution/gateways/brcode.js";
import * as svc from "./network.service.js";

const id = z.object({ id: z.string().uuid() });
const contact = z.string().trim().max(200).optional();
export const paymentBody = z.discriminatedUnion("method", [
  z.object({ method: z.literal("platform"), contact }).strict(),
  z.object({ method: z.literal("pix_key"), contact, pixKeyType: z.enum(KEY_TYPES), pixKey: z.string().trim().min(5).max(120),
    pixName: z.string().trim().min(2).max(60), pixCity: z.string().trim().min(2).max(40) }).strict(),
  z.object({ method: z.literal("mercadopago"), contact, accessToken: z.string().trim().min(20).max(600).optional() }).strict(),
  z.object({ method: z.literal("infinitepay"), contact, handle: z.string().trim().min(2).max(41), apiKey: z.string().trim().min(8).max(600).optional() }).strict(),
]);

/**
 * Convite, recebimento e pedidos da rede. As mesmas rotas servem ao Superadmin (rede DeltaTV) e ao Admin (rede dele):
 * muda só o `networkOf(req)` e as permissões de cada ação.
 */
export function networkRouter({ networkOf, allow }) {
  const router = Router();
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  router.get("/network", allow("view"), async (req, res) => res.json(await svc.networkSettings(networkOf(req))));
  router.post("/network/invite", allow("invite"), async (req, res) => res.status(201).json(await svc.createInvite(networkOf(req), actorOf(req))));
  router.delete("/network/invite", allow("invite"), async (req, res) => res.json(await svc.removeInvite(networkOf(req), actorOf(req))));
  router.put("/network/payment", allow("payment"), profileSensitiveLimiter, validate({ body: paymentBody }),
    async (req, res) => {
      await svc.savePayment(networkOf(req), req.valid.body, actorOf(req));
      res.json(await svc.networkSettings(networkOf(req)));
    });
  router.get("/orders", allow("orders"), validate({ query: z.object({ ...pageQuery }) }),
    async (req, res) => res.json(await svc.listOrders({ networkId: networkOf(req) }, req.valid.query)));
  router.post("/orders/:id/confirm", allow("decide"), validate({ params: id }),
    async (req, res) => res.json(await svc.confirmOrder({ networkId: networkOf(req) }, req.valid.params.id, actorOf(req))));
  router.post("/orders/:id/reject", allow("decide"), validate({ params: id, body: z.object({ reason: z.string().trim().min(3).max(300) }).strict() }),
    async (req, res) => res.json(await svc.rejectOrder({ networkId: networkOf(req) }, req.valid.params.id, req.valid.body.reason, actorOf(req))));
  return router;
}

/** Recebimento e confirmação mexem com dinheiro: nunca por impersonação. */
export const noImpersonation = (req) => {
  if (req.impersonator) throw new AppError(403, "NO_IMPERSONATION", "Esta operação não é permitida por impersonação.");
};

/* ---------- Webhook do Mercado Pago das redes: /api/v1/webhooks/revenda-pro ---------- */
export const revendaProWebhooks = Router();
revendaProWebhooks.post("/mercadopago/:id", webhookLimiter, validate({ params: id }), async (req, res) => {
  await svc.webhookOrder(req.valid.params.id);
  res.status(200).json({ ok: true });
});
revendaProWebhooks.post("/infinitepay/:id", webhookLimiter, validate({ params: id }), async (req, res) => {
  const transactionNsu = String(req.body?.transaction_nsu ?? "");
  const slug = String(req.body?.invoice_slug ?? req.body?.slug ?? "");
  if (/^[\w-]{1,160}$/.test(transactionNsu) && /^[\w-]{1,160}$/.test(slug)) await svc.verifyInfinitePay(req.valid.params.id, { transactionNsu, slug });
  res.status(200).json({ success: true });
});
