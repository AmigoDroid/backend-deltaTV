import { Router } from "express";
import QRCode from "qrcode";
import { createHash } from "node:crypto";
import { z } from "zod";
import { validate } from "../../shared/validate.js";
import { AppError } from "../../shared/errors.js";
import { activationIpLimiter, partnerCodeIpLimiter, partnerCredLimiter, refreshLimiter, deviceRegistrationLimiter, msxRegisterLimiter, msxIdentityLimiter, pairingPollLimiter, heartbeatLimiter } from "../../middleware/security.js";
import { registerDevice, pollRegistration } from "../devices/registration.service.js";
import { noticeForActivation } from "../clients/expiry-notice.service.js";
import { claimRemoteCommands, acknowledgeRemoteCommand } from "../../realtime/remote-control.service.js";
import { requireDevice } from "../access/access.middleware.js";
import { removeListFromTv } from "../devices/device-lists-manage.service.js";
import { resolveIdentity, cookieId, setIdCookie, validId, validHw } from "./msx-identity.js";
import { refreshSession } from "../access/access.service.js";
import { Device } from "../../db/models/index.js";
import * as activationService from "../activations/activation.service.js";
import { xtreamCredentialsOf, probeAccount } from "../xtream/xtream.service.js";
import { themeVersionFor } from "../app-theme/theme.service.js";
import { relayXtream } from "./msx-relay.js";
import { searchCatalog } from "./msx-search.js";
import { tmdbDetails, tmdbSeason, tmdbImage, allow as tmdbAllow } from "./msx-tmdb.js";

const router = Router();
const noStore = (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); };
router.use(noStore);

/*
 * Marca da TV (o app detecta pelo navegador: Tizen = Samsung, webOS/NetCast = LG). Só muda o rótulo da instalação
 * (samsungtv-/lgtv-/webtv-) e, com ele, a plataforma do aparelho no painel. O MAC virtual é o MESMO para qualquer marca
 * (vem só do deviceId), então quem já entrava pelo MSX continua com o mesmo aparelho e as mesmas listas.
 */
const TV_PREFIX = { samsung: "samsungtv", lg: "lgtv", web: "webtv" };
const PLATFORM_OF = { samsung: "tizen", lg: "webos", web: "web" };
const tvSchema = z.enum(["samsung", "lg", "web"]).optional();
const installationFor = (deviceId, tv = "web") => {
  const hex = createHash("sha256").update(`deltatv-msx:${deviceId}`).digest("hex").slice(0, 12).toUpperCase();
  const mac = hex.match(/.{2}/g).join(":");
  return { mac, installationId: `${TV_PREFIX[tv] || "webtv"}-${hex}` };
};
const msxDeviceFields = (tv = "web") => ({ platform: PLATFORM_OF[tv] || "web", appId: "delta-tv-msx" });
const loginBody = z.object({
  code: z.string().trim().regex(/^[A-Za-z0-9]{4,12}$/),
  username: z.string().min(1).max(128),
  password: z.string().min(1).max(128),
  deviceId: z.string().trim().min(8).max(200),
  tv: tvSchema,
});
const meta = (req) => ({ ip: req.ip, userAgent: req.get("user-agent") });
const activationJson = (r, installationId) => ({
  activationId: r.activation.id,
  expiresAt: r.expiresAt,
  reused: r.reused ?? false,
  installationId,
  tokens: { accessToken: r.session.accessToken, refreshToken: r.session.refreshToken, expiresIn: r.session.expiresIn },
});

router.post("/login", activationIpLimiter, partnerCodeIpLimiter, partnerCredLimiter, validate({ body: loginBody }), async (req, res) => {
  const tv = req.valid.body.tv || "web";
  const { mac, installationId } = installationFor(req.valid.body.deviceId, tv);
  const prepared = await activationService.preparePartnerActivation({
    code: req.valid.body.code,
    username: req.valid.body.username,
    password: req.valid.body.password,
    web: false, // MSX não usa a política HTTPS do PlayerWeb
  });
  const result = await activationService.activatePrepared({ prepared, mac, installationId, meta: meta(req) });
  await activationService.noteTrial(prepared, mac);
  const device = await Device.findByPk(result.activation.deviceId);
  if (device) await device.update({ ...msxDeviceFields(tv), identifierType: "install_uuid", deviceKey: `web:delta-tv-msx:${req.valid.body.deviceId}` });
  res.status(result.reused ? 200 : 201).json({ ...activationJson(result, installationId), mac });
});

/*
 * Ativação pelo QR (igual Roku/Android): a TV mostra o QR e o MAC virtual; a revenda lê o QR no painel e gera o teste ou
 * coloca usuário/senha. A TV consulta /register/status (e recebe o aviso pelo canal do MAC) até a lista chegar.
 */
const registerBody = z.object({ deviceId: z.string().trim().min(8).max(200), tv: tvSchema });
async function markMsxDevice(mac, tv) {
  const device = await Device.findOne({ where: { mac } });
  if (device && (device.platform !== msxDeviceFields(tv).platform || device.appId !== "delta-tv-msx")) await device.update(msxDeviceFields(tv)).catch(() => {});
}
// Identidade da TV (um MAC único e estável por aparelho): ver msx-identity.js.
const identityBody = z.object({
  deviceId: z.string().trim().max(200).optional(),
  hw: z.string().trim().max(200).optional(),          // hash do aparelho vindo do MSX (plugin.html)
  hwSource: z.enum(["mac", "sys", "msx"]).optional(),
  tv: tvSchema,
  fp: z.object({ screen: z.string().max(20).optional(), tz: z.string().max(60).optional(), lang: z.string().max(20).optional() }).strict().optional(),
}).strict();
router.post("/identity", msxIdentityLimiter, validate({ body: identityBody }), async (req, res) => {
  const b = req.valid.body;
  const known = (validId(b.deviceId) ? b.deviceId.trim() : null) || cookieId(req);
  const out = await resolveIdentity({ known, hw: validHw(b.hw) ? b.hw.trim() : null, hwSource: b.hwSource,
    ip: req.ip, ua: String(req.get("user-agent") || "").slice(0, 400), tv: b.tv || "web" });
  setIdCookie(res, out.deviceId);
  res.json({ deviceId: out.deviceId, source: out.source, mac: installationFor(out.deviceId, b.tv || "web").mac });
});

router.post("/register", deviceRegistrationLimiter, msxRegisterLimiter, validate({ body: registerBody }), async (req, res) => {
  const tv = req.valid.body.tv || "web";
  const { mac, installationId } = installationFor(req.valid.body.deviceId, tv);
  const out = await registerDevice({ mac, installationId });
  await markMsxDevice(mac, tv);
  const pairing = out.pairing;
  res.json({
    mac, installationId, status: out.status, configured: !!out.configured,
    trial: out.trial || null,
    pairing: pairing ? {
      expiresAt: pairing.expiresAt,
      registrationToken: pairing.registrationToken,
      // QR pronto (data:image/png): o navegador da TV não precisa de biblioteca de QR.
      qr: await QRCode.toDataURL(pairing.url, { errorCorrectionLevel: "M", margin: 1, width: 360 }),
    } : null,
  });
});
router.post("/register/status", pairingPollLimiter, validate({ body: registerBody.extend({ registrationToken: z.string().min(40).max(100) }) }), async (req, res) => {
  const tv = req.valid.body.tv || "web";
  const { mac, installationId } = installationFor(req.valid.body.deviceId, tv);
  const out = await pollRegistration({ mac, installationId, registrationToken: req.valid.body.registrationToken, meta: meta(req) });
  if (!out.tokens) return res.json({ configured: false, status: out.status || "awaiting_configuration" });
  res.json({ configured: true, mac, installationId, activationId: out.activationId, tokens: out.tokens,
    lists: (out.activations || []).filter((l) => l.tokens).length });
});

router.post("/session/refresh", refreshLimiter, validate({ body: z.object({ refreshToken: z.string().min(20).max(200), installationId: z.string().regex(/^(webtv|samsungtv|lgtv)-[A-F0-9]{12}$/) }) }), async (req, res) => {
  const result = await refreshSession(req.valid.body.refreshToken, { installationId: req.valid.body.installationId });
  res.json({ expiresAt: result.decision.expiresAt, tokens: result.tokens });
});

// Imagens públicas do TMDB (capa, banner, fotos de episódio) entregues por aqui: <img> não envia o token da sessão, por isso fica antes do requireDevice.
// Só tamanhos e nomes de arquivo conhecidos (msx-tmdb.js), destino fixo em image.tmdb.org.
router.get("/tmdb/img/:size/:file", async (req, res) => {
  tmdbAllow(`img:${req.ip}`, Date.now(), 600);
  const img = await tmdbImage({ size: req.params.size, file: req.params.file });
  if (!img) return res.status(404).end();
  res.set("Cache-Control", "public, max-age=604800, immutable").type(img.type).send(img.body);
});

router.use(requireDevice());

router.get("/me", (req, res) => res.json({
  activationId: req.device.activation.id,
  expiresAt: req.device.decision.expiresAt,
  partnerId: req.device.activation.partnerId,
  playlistName: req.device.activation.playlistName || "Minha lista",
}));

/* Marca da TV para quem já entrou antes (sessões antigas ficaram como "web"): só muda o rótulo do aparelho no painel. */
router.post("/device", heartbeatLimiter, validate({ body: z.object({ tv: z.enum(["samsung", "lg", "web"]) }).strict() }), async (req, res) => {
  const device = req.device.activation.deviceId ? await Device.findByPk(req.device.activation.deviceId) : null;
  const want = msxDeviceFields(req.valid.body.tv);
  if (device && (device.platform !== want.platform || device.appId !== want.appId)) await device.update(want);
  res.json({ ok: true, platform: want.platform });
});

/* Aviso de vencimento da revenda (mesma regra das TVs Roku/Android): só da lista desta sessão. */
router.get("/expiry-notice", heartbeatLimiter, validate({ query: z.object({ launchId: z.string().uuid().optional() }).strict() }), async (req, res) =>
  res.json(await noticeForActivation(req.device.activation.id, req.valid.query.launchId)));

/* Comandos remotos do painel pelo HTTPS (quando o canal do MAC não conecta): buscar e confirmar. */
router.get("/commands", heartbeatLimiter, async (req, res) =>
  res.json({ ok: true, commands: await claimRemoteCommands(req.device.activation.id, "https", req.device.activation.deviceId ?? null) }));
router.post("/commands/:id/ack", heartbeatLimiter, validate({ params: z.object({ id: z.string().uuid() }), body: z.object({
  status: z.enum(["executed", "failed", "refused"]), errorCode: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  result: z.object({ rttMs: z.number().int().min(0).max(30000).optional() }).strict().optional() }).strict() }), async (req, res) =>
  res.json(await acknowledgeRemoteCommand({ id: req.valid.params.id, activationId: req.device.activation.id, deviceId: req.device.activation.deviceId ?? null,
    status: req.valid.body.status, errorCode: req.valid.body.errorCode, result: req.valid.body.result })));

// "Apagar lista" na TV: apaga a lista no SERVIDOR (igual Android/Roku), não só no aparelho. Sem isso a lista antiga
// voltava sozinha no QR e a revenda não conseguia mandar outra ("Esta TV já tem acesso ativo").
router.post("/list/remove", heartbeatLimiter, async (req, res) => {
  const out = await removeListFromTv({ currentActivation: req.device.activation, targetActivationId: req.device.activation.id, meta: meta(req) });
  if (out.removed) await req.device.session.update({ revokedAt: new Date() }).catch(() => {});
  res.json(out);
});

router.post("/session/logout", async (req, res) => {
  await req.device.session.update({ revokedAt: new Date() });
  res.status(204).end();
});

// Credenciais do provedor para a REPRODUÇÃO (o <video> do aparelho abre /live|movie|series/usuário/senha/id direto no provedor).
// O catálogo (categorias, canais, filmes, séries) vai pelo relay GET /api abaixo, porque painéis Xtream quase nunca liberam CORS.
// "baseUrl" é sempre http:// (compatível com o app só-HTTP); "originalBaseUrl" é o endereço como está cadastrado no provedor,
// usado pela interface quando ela própria foi aberta por HTTPS (conteúdo misto bloqueia http dentro de página https).
const originOf = (raw, protocol) => { const u = new URL(raw); if (protocol) u.protocol = protocol; return u.origin; };

async function providerCredentials(req) {
  const cred = await xtreamCredentialsOf(req.device.activation);
  if (!cred.verifiedAlternative) {
    const probe = await probeAccount(cred);
    if (!probe.ok && probe.reason === "invalid") {
      throw new AppError(403, "PROVIDER_ACCOUNT_INVALID", probe.status
        ? `A conta no provedor está ${probe.status}. Contate seu fornecedor.`
        : "Usuário ou senha recusados pelo provedor. Contate seu fornecedor.");
    }
  }
  return cred;
}

router.get("/xtream", async (req, res) => {
  const cred = await providerCredentials(req);
  res.json({
    baseUrl: originOf(cred.baseUrl, "http:"),
    originalBaseUrl: originOf(cred.baseUrl),
    username: cred.username,
    password: cred.password,
    expiresAt: req.device.decision.expiresAt,
    themeVersion: await themeVersionFor(req.device.activation), // tema da revenda: a TV só busca /client/theme se for outra
  });
});

// Catálogo Xtream por relay: ?action=get_vod_streams&category_id=12 (lista fechada em msx-relay.js).
router.get("/api", async (req, res) => {
  const cred = await xtreamCredentialsOf(req.device.activation);
  const body = await relayXtream(cred, req.query);
  res.type("application/json").send(body);
});

// Busca por nome no catálogo, feita aqui (a TV não baixa mais a lista inteira): ?kind=live|movie|series&q=texto[&category_id=12][&limit=60]
const searchQuery = z.object({
  kind: z.enum(["live", "movie", "series"]),
  q: z.string().trim().min(2).max(60),
  category_id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).optional(),
  limit: z.string().regex(/^\d{1,3}$/).optional(),
});
router.get("/search", async (req, res) => {
  const r = searchQuery.safeParse(req.query);
  if (!r.success) throw new AppError(400, "MSX_PARAM_INVALID", "Digite pelo menos 2 letras.");
  tmdbAllow(`s:${req.device.activation.id}`, Date.now(), 120);
  const cred = await xtreamCredentialsOf(req.device.activation);
  const items = await searchCatalog(cred, r.data.kind, r.data.q, { categoryId: r.data.category_id || "", limit: Math.min(Number(r.data.limit) || 60, 150) });
  res.json({ items });
});

// TMDB (capa, banner, sinopse, nota, elenco e fotos dos episódios). Só metadados; o token fica na VPS (msx-tmdb.js).
const tmdbQuery = (schema, req) => {
  const r = schema.safeParse(req.query);
  if (!r.success) throw new AppError(400, "MSX_PARAM_INVALID", "Parâmetros inválidos.");
  tmdbAllow(req.device.activation.id);
  return r.data;
};
const detailsQuery = z.object({
  kind: z.enum(["movie", "series"]),
  title: z.string().trim().min(1).max(200),
  year: z.string().regex(/^(19|20)\d\d$/).optional(),
});
const seasonQuery = z.object({ id: z.string().regex(/^\d{1,9}$/), season: z.string().regex(/^\d{1,3}$/) });

// { details: {...} } ou { details: null } quando não há correspondência confiável
router.get("/tmdb/details", async (req, res) => {
  res.json({ details: await tmdbDetails(tmdbQuery(detailsQuery, req)) });
});
// { episodes: { "1": { still, name, overview, runtime }, ... } }
router.get("/tmdb/season", async (req, res) => {
  res.json({ episodes: await tmdbSeason(tmdbQuery(seasonQuery, req)) });
});

export default router;
