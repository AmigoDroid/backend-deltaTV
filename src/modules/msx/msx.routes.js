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
import { relayXtream } from "./msx-relay.js";
import { searchCatalog } from "./msx-search.js";
import { tmdbDetails, tmdbSeason, tmdbImage, allow as tmdbAllow } from "./msx-tmdb.js";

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
