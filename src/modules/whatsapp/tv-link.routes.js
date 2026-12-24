import { fileURLToPath } from "node:url";
import { Router } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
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
/** No domínio dos links (TV_LINK_URL) só existe esta página: /CODIGO vira /ativar/CODIGO, e nenhuma rota da API responde por lá. */
export function tvLinkDomain(req, _res, next) {
  const host = env.tvLinkUrl && new URL(env.tvLinkUrl).host;
  if (host && String(req.get("host") || "").toLowerCase() === host && !/^\/ativar(\/|$)/.test(req.url)) req.originalUrl = req.url = `/ativar${req.url}`;
  next();
}
const SAFE = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow" };
const jsqr = fileURLToPath(new URL("./public/jsqr.js", import.meta.url));

router.get("/leitor.js", (_req, res) => res.set("Cache-Control", "public, max-age=604800").type("js").sendFile(jsqr));
router.get("/:token/info", pairingResolveLimiter, async (req, res) => res.set(SAFE).json(await tvLinkInfo(req.params.token)));
router.post("/:token", tvLinkLimiter, validate({ body: z.object({ mac: z.string().trim().max(40).optional(), pair: z.string().regex(/^[A-Za-z0-9_-]{20,200}$/).optional(), phone: z.literal(true).optional() }).strict()
  .refine((b) => !!b.mac !== !!b.pair, "Leia o QR Code ou digite o MAC.") }), async (req, res) => res.set(SAFE).json(await activateByLink(req.params.token, req.valid.body, { ip: req.ip })));
router.get("/favicon.ico", (_req, res) => res.status(204).end());
router.get("/:token", (_req, res) => {
  res.set({ ...SAFE, "Permissions-Policy": "camera=(self)",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' blob: data:; media-src 'self' blob: mediastream:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
  res.type("html").send(tvLinkPage);
});
router.get("/", (_req, res) => res.set(SAFE).type("html").send('<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ativar canais na TV</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0716;color:#f4f1ff;font:18px/1.5 system-ui,sans-serif;text-align:center;padding:24px"><p>Abra o link completo que você recebeu no WhatsApp.</p>'));
export default router;
