import { Router } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import { validate } from "../../shared/validate.js";
import { AppError } from "../../shared/errors.js";
import { env } from "../../config/env.js";
import { activationIpLimiter, partnerCodeIpLimiter, partnerCredLimiter, refreshLimiter } from "../../middleware/security.js";
import { requireDevice } from "../access/access.middleware.js";
import { refreshSession, playTokenFor } from "../access/access.service.js";
import { Device } from "../../db/models/index.js";
import * as activationService from "../activations/activation.service.js";
import { xtreamAccountOf } from "../xtream/xtream.client.js";
import * as catalog from "../xtream/xtream.catalog.js";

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
    web: true,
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

async function accountFor(req) {
  const account = await xtreamAccountOf(req.device.activation);
  if (!account) throw new AppError(422, "XTREAM_UNAVAILABLE", "A lista vinculada não oferece catálogo Xtream compatível com o MSX.");
  return account;
}
const kindSchema = z.enum(["live", "movie", "series"]);
const pageQuery = z.object({ kind: kindSchema, groupId: z.string().regex(/^xg_\d{1,10}$/), cursor: z.string().max(200).optional(), pageSize: z.coerce.number().int().min(1).max(100).optional(), q: z.string().max(100).optional() });

router.get("/catalog/groups", validate({ query: z.object({ kind: kindSchema }) }), async (req, res) => {
  const data = await catalog.listGroups({ account: await accountFor(req), kind: req.valid.query.kind });
  res.json(data);
});

router.get("/catalog/items", validate({ query: pageQuery }), async (req, res) => {
  const { kind, groupId, cursor, pageSize, q } = req.valid.query;
  const account = await accountFor(req);
  const data = kind === "series"
    ? await catalog.listSeries({ account, groupId, cursor, pageSize, q })
    : await catalog.listItems({ account, kind, groupId, cursor, pageSize, q });
  const token = playTokenFor(req.device.activation.id, req.device.session.id);
  const collection = kind === "series" ? data.series : data.items;
  const items = collection.map((item) => ({
    ...item,
    playUrl: kind === "series" ? null : `${env.publicBaseUrl}/api/v1/play/me/${item.id}${item.ext || ""}?t=${encodeURIComponent(token)}`,
  }));
  res.json({ ...data, [kind === "series" ? "series" : "items"]: items });
});

router.get("/catalog/series/:seriesId/seasons", validate({ params: z.object({ seriesId: z.string().regex(/^xs\d{1,12}$/) }) }), async (req, res) => {
  res.json(await catalog.listSeasons({ account: await accountFor(req), seriesId: req.valid.params.seriesId }));
});

router.get("/catalog/series/:seriesId/episodes", validate({
  params: z.object({ seriesId: z.string().regex(/^xs\d{1,12}$/) }),
  query: z.object({ season: z.coerce.number().int().min(0).optional(), cursor: z.string().max(200).optional(), pageSize: z.coerce.number().int().min(1).max(100).optional() }),
}), async (req, res) => {
  const data = await catalog.listEpisodes({ account: await accountFor(req), seriesId: req.valid.params.seriesId, ...req.valid.query });
  const token = playTokenFor(req.device.activation.id, req.device.session.id);
  res.json({ ...data, episodes: data.episodes.map((item) => ({
    ...item,
    playUrl: `${env.publicBaseUrl}/api/v1/play/me/${item.id}${item.ext || ""}?t=${encodeURIComponent(token)}`,
  })) });
});

export default router;
