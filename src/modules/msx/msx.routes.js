import { Router } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import { validate } from "../../shared/validate.js";
import { AppError } from "../../shared/errors.js";
import { activationIpLimiter, partnerCodeIpLimiter, partnerCredLimiter, refreshLimiter } from "../../middleware/security.js";
import { requireDevice } from "../access/access.middleware.js";
import { refreshSession } from "../access/access.service.js";
import { Device } from "../../db/models/index.js";
import * as activationService from "../activations/activation.service.js";
import { xtreamCredentialsOf, probeAccount } from "../xtream/xtream.service.js";

const router = Router();
const noStore = (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); };
router.use(noStore);

const loginBody = z.object({
  code: z.string().trim().regex(/^[A-Za-z0-9]{4,12}$/),
  username: z.string().min(1).max(128),
  password: z.string().min(1).max(128),
  deviceId: z.string().trim().min(8).max(200),
});
const installationFor = (deviceId) => {
  const hex = createHash("sha256").update(`deltatv-msx:${deviceId}`).digest("hex").slice(0, 12).toUpperCase();
  const mac = hex.match(/.{2}/g).join(":");
  return { mac, installationId: `webtv-${hex}` };
};
const meta = (req) => ({ ip: req.ip, userAgent: req.get("user-agent") });
const activationJson = (r, installationId) => ({
  activationId: r.activation.id,
  expiresAt: r.expiresAt,
  reused: r.reused ?? false,
  installationId,
  tokens: { accessToken: r.session.accessToken, refreshToken: r.session.refreshToken, expiresIn: r.session.expiresIn },
});

router.post("/login", activationIpLimiter, partnerCodeIpLimiter, partnerCredLimiter, validate({ body: loginBody }), async (req, res) => {
  const { mac, installationId } = installationFor(req.valid.body.deviceId);
  const prepared = await activationService.preparePartnerActivation({
    code: req.valid.body.code,
    username: req.valid.body.username,
    password: req.valid.body.password,
    web: false, // MSX não usa a política HTTPS do PlayerWeb
  });
  const result = await activationService.activatePrepared({ prepared, mac, installationId, meta: meta(req) });
  const device = await Device.findByPk(result.activation.deviceId);
  if (device) await device.update({ platform: "web", appId: "delta-tv-msx", identifierType: "install_uuid", deviceKey: `web:delta-tv-msx:${req.valid.body.deviceId}` });
  res.status(result.reused ? 200 : 201).json(activationJson(result, installationId));
});

router.post("/session/refresh", refreshLimiter, validate({ body: z.object({ refreshToken: z.string().min(20).max(200), installationId: z.string().regex(/^webtv-[A-F0-9]{12}$/) }) }), async (req, res) => {
  const result = await refreshSession(req.valid.body.refreshToken, { installationId: req.valid.body.installationId });
  res.json({ expiresAt: result.decision.expiresAt, tokens: result.tokens });
});

router.use(requireDevice());

router.get("/me", (req, res) => res.json({
  activationId: req.device.activation.id,
  expiresAt: req.device.decision.expiresAt,
  partnerId: req.device.activation.partnerId,
  playlistName: req.device.activation.playlistName || "Minha lista",
}));

router.post("/session/logout", async (req, res) => {
  await req.device.session.update({ revokedAt: new Date() });
  res.status(204).end();
});

// Conexão DIRETA com o provedor (como o app Roku): o servidor só valida a licença e entrega painel + usuário + senha.
// Quem consulta o painel Xtream (categorias, canais, filmes, séries) e reproduz é o próprio MSX; nada passa pela API/proxy.
// O MSX usa SOMENTE HTTP: o endereço do painel é sempre devolvido com http://.
const httpOrigin = (raw) => { const u = new URL(raw); u.protocol = "http:"; return u.origin; };

router.get("/xtream", async (req, res) => {
  const cred = await xtreamCredentialsOf(req.device.activation);
  if (!cred.verifiedAlternative) {
    const probe = await probeAccount(cred);
    if (!probe.ok && probe.reason === "invalid") {
      throw new AppError(403, "PROVIDER_ACCOUNT_INVALID", probe.status
        ? `A conta no provedor está ${probe.status}. Contate seu fornecedor.`
        : "Usuário ou senha recusados pelo provedor. Contate seu fornecedor.");
    }
  }
  res.json({
    baseUrl: httpOrigin(cred.baseUrl),
    username: cred.username,
    password: cred.password,
    expiresAt: req.device.decision.expiresAt,
  });
});

export default router;
