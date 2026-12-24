import { fileURLToPath } from "node:url";
import { Router } from "express";
import { z } from "zod";
import { validate } from "../../shared/validate.js";
import { tvLinkLimiter, pairingResolveLimiter } from "../../middleware/security.js";
import { activateByLink, tvLinkInfo } from "./tv-link.service.js";
import { tvLinkPage } from "./tv-link.page.js";

/**
 * Link do cliente (enviado pelo bot) para pôr os canais na TV:
 *   GET  /ativar/:token        → a página (câmera e campo do MAC)
 *   GET  /ativar/:token/info   → nome da loja
 *   POST /ativar/:token        → { mac } ou { pair } (código do QR): sobe a lista na TV
 */
const router = Router();
const SAFE = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow" };
const jsqr = fileURLToPath(new URL("./public/jsqr.js", import.meta.url));

router.get("/leitor.js", (_req, res) => res.set("Cache-Control", "public, max-age=604800").type("js").sendFile(jsqr));
router.get("/:token/info", pairingResolveLimiter, async (req, res) => res.set(SAFE).json(await tvLinkInfo(req.params.token)));
router.post("/:token", tvLinkLimiter, validate({ body: z.object({ mac: z.string().trim().max(40).optional(), pair: z.string().regex(/^[A-Za-z0-9_-]{20,200}$/).optional() }).strict()
  .refine((b) => !!b.mac !== !!b.pair, "Leia o QR Code ou digite o MAC.") }), async (req, res) => res.set(SAFE).json(await activateByLink(req.params.token, req.valid.body, { ip: req.ip })));
router.get("/:token", (_req, res) => {
  res.set({ ...SAFE, "Permissions-Policy": "camera=(self)",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' blob: data:; media-src 'self' blob: mediastream:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
  res.type("html").send(tvLinkPage);
});
export default router;
