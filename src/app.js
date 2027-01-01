import {panelMessages,clientMessages} from "./modules/tv-messages/routes.js";
import {authenticate} from './middleware/authenticate.js';
import {maintenanceGate,publicControls} from './modules/superadmin/settings.js';
import { backupPublic, restoreGate } from './modules/backup/backup.routes.js';
import { broadcastDeviceHint } from "./realtime/device-channel.js";
import { classifyDeviceChange } from "./realtime/change-routing.js";
import express from "express";
import { fileURLToPath } from "node:url";
import msxRoutes from "./modules/msx/msx.routes.js";
import { broadcastChange } from "./realtime/socket.js";
import { invalidateDashboardCache } from "./modules/dashboard/dashboard.routes.js";
import helmet from "helmet";
import cors from "cors";
import { env } from "./config/env.js";
import { AppError, errorHandler } from "./shared/errors.js";
import { requestContext, apiLimiter, mirrorLimiter, clientLimiter } from "./middleware/security.js";
import { securityShield } from "./modules/security/shield.js";
import { whatsappWebhook, whatsappPix } from "./modules/whatsapp/whatsapp.routes.js";
import appRenewRoutes from "./modules/whatsapp/app-renew.routes.js";
import { publicRouter as whiteLabelPublic } from "./modules/white-label/white-label.routes.js";
import authRoutes from "./modules/auth/auth.routes.js";
import contentPartnerRoutes from "./modules/provider-monitor/monitor.routes.js";
import adminRoutes from "./modules/admin.routes.js";
import clientRoutes from "./modules/activations/client.routes.js";
import portalRoutes from "./modules/portal/portal.routes.js";
import revendaRoutes from "./modules/revenda-pro/revenda-pro.routes.js";
import { themeFiles } from "./modules/app-theme/theme.routes.js";
import { brandLogo } from "./modules/revenda-pro/brand.service.js";
import { revendaProWebhooks } from "./modules/revenda-pro/network.routes.js";
import webhookRoutes from "./modules/billing/webhook.routes.js";
import { webhookRouter as pixWebhookRoutes } from "./modules/pix/pix.routes.js";
import { webhookMasterPixRouter } from "./modules/distribution/master-pix.routes.js";
import {portalSalesWebhook} from "./modules/partner-portal-sales/sales.routes.js";
import { networkFinanceWebhooks } from "./modules/network-finance/finance.routes.js";
import tvLinkRoutes, { tvLinkDomain } from "./modules/whatsapp/tv-link.routes.js";
import pairingRoutes from "./modules/devices/pairing.routes.js";
import clientAppPublicRouter from "./modules/client-apps/client-app-public.routes.js";
import deviceAccessRoutes from "./modules/devices/device-access.routes.js";
import playRoutes from "./modules/sources/delivery.routes.js";
import mirrorRoutes from "./modules/mirror/mirror.routes.js";
import heartbeatRoutes from "./modules/devices/presence.routes.js";
import { publicRouter as appDownloadFiles } from "./modules/downloads/download.routes.js";
import installationRoutes from "./modules/downloads/installation.routes.js";
import { publicRouter as storePublic, imageRouter as storeImages, fileRouter as storeFiles } from "./modules/store/store.routes.js";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", env.trustProxy);
  app.use(tvLinkDomain);
  app.use(requestContext);
  // Escudo: bloqueia IPs que atacam a API (painel admin → Segurança). Rotas dos aparelhos nunca são bloqueadas.
  app.use(securityShield());
  // Interface e configuração pública do Media Station X: servida na raiz "/" (domínio dedicado x.deltatv.com.br) e também em "/msx".
  // IMPORTANTE: fica ANTES do helmet e do CORS da API. O MSX (msx.benzac.de) busca start.json/menu.json de OUTRA origem; o CORS da API
  // só aceita as origens do painel e respondia 403 sem Access-Control-Allow-Origin, que o navegador mostra como "status: 0".
  // Estes arquivos são públicos e somente leitura, então recebem "Access-Control-Allow-Origin: *" (só quando o arquivo é de fato servido).
  // CSP: o app abre por http ou https; provedor e imagens podem ser http: ou https:; hls.js usa blob: (worker e MSE).
  const msxCsp = [
    "default-src 'self'",
    "script-src 'self' https://msx.benzac.de http://msx.benzac.de", // plugin.html: biblioteca oficial do MSX (identificação da TV)
    "script-src-attr 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: http: https:",
    "media-src 'self' http: https: blob:",
    "connect-src 'self' http: https: ws: wss:", // ws/wss: canal em tempo real pelo MAC (/ws/device), como Roku/Android
    "worker-src 'self' blob:",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
  const apiHost = (() => { try { return new URL(env.publicBaseUrl).host; } catch { return ""; } })();
  // Nunca forçar https neste host: o navegador da TV pode ter guardado HSTS (o helmet envia 1 ano + includeSubDomains).
  // Numa resposta HTTPS, "max-age=0" manda o navegador ESQUECER esse HSTS; em http o cabeçalho é ignorado, então não se envia nada.
  const msxHsts = (req, res) => {
    res.removeHeader("Strict-Transport-Security");
    if (req.secure && req.get("host") !== apiHost) res.setHeader("Strict-Transport-Security", "max-age=0");
  };
  const msxNoHsts = (req, res, next) => { msxHsts(req, res); next(); };
  const msxStatic = express.static(fileURLToPath(new URL("./modules/msx/public", import.meta.url)), {
    index: "index.html",
    fallthrough: true,
    setHeaders: (res, filePath) => {
      msxHsts(res.req, res);
      res.setHeader("Content-Security-Policy", msxCsp);
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      res.setHeader("X-Content-Type-Options", "nosniff");
      // TVs guardam cache de forma agressiva: HTML/JSON/JS/CSS sempre revalidam; só as bibliotecas e imagens podem ficar em cache.
      res.setHeader("Cache-Control", /\/(vendor|img)\//.test(filePath.replace(/\\/g, "/")) ? "public, max-age=86400" : "no-cache");
    },
  });
  app.use("/msx", msxStatic);
  app.use("/", msxStatic);

  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
  app.use(
    cors((req, done) => done(null, {
      origin(origin, cb) {
        // Sem Origin (apps nativos, curl, players) é permitido; navegadores só nas origens configuradas.
        const sameHostMsx = /^\/api\/v1\/msx(\/|$)/.test(req.path) && (() => { try { return new URL(origin).host === req.get("host"); } catch { return false; } })();
        if (!origin || origin === `${req.protocol}://${req.get("host")}` || sameHostMsx || env.corsOrigins.includes(origin) ||
          (origin === env.partnerPortalUrl && /^\/api\/v1\/public\/client-apps\//.test(req.path)) ||
          (env.storeOrigins.includes(origin) && /^\/api\/v1\/store(\/|$)/.test(req.path))) return cb(null, true);
        return cb(new AppError(403, "CORS_NOT_ALLOWED", "Origem não permitida."));
      },
      methods: ["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"],
      exposedHeaders: ["Content-Range", "Accept-Ranges", "Content-Length"],
      allowedHeaders: ["Content-Type", "Authorization", "Range", "X-Webhook-Signature", "X-Webhook-Timestamp", "X-App-Registration-Key"],
    })),
  );
  // Backup: download e andamento da restauração têm prova própria e respondem mesmo com o banco sendo trocado; o resto espera.
  app.use("/api/v1", backupPublic);
  app.use(restoreGate);
  // Importação de até 32 MB: validar papel ANTES de analisar payload grande.
  app.use('/api/v1/admin/control/data/import', authenticate, (req,_res,next) => {
    if(req.user?.role !== 'superadmin')
      return next(new AppError(403,'DELTATV_ONLY','Importação de dados exclusiva da DeltaTV.'));
    next();
  }, express.json({limit:'32mb'}));
  // rawBody é necessário para validar a assinatura HMAC dos webhooks.
  // Ao conectar, a Evolution manda a lista de contatos de uma vez.
  app.use("/api/v1/whatsapp/webhook", express.json({ limit: "2mb" }));
  app.use(express.json({ limit: "256kb", verify: (req, _res, buf) => { req.rawBody = buf; } }));

  // Reprodução (gateway /api/v1/play e rota espelho Xtream): ficam ANTES do limitador global — playlists HLS fazem
  // requisições contínuas e várias TVs compartilham o mesmo IP. Cada uma tem o seu limitador por credencial.
  app.use("/api/v1/play", mirrorLimiter, playRoutes);
  app.use(mirrorRoutes);
  // Heartbeat de presença: também antes do limitador global (várias TVs no mesmo IP); tem o seu limitador por token.
  app.use("/api/v1/client/heartbeat", heartbeatRoutes);

  // Arquivos (APK) hospedados na VPS: público, sem login; as TVs/aparelhos dos clientes baixam daqui.
  app.use("/dl", appDownloadFiles);
  // Loja Delta TV: imagens e pacotes públicos (sem login).
  app.use("/loja-arquivos", storeImages);
  app.use("/loja-dl", storeFiles);
  // Imagens do tema dos apps ("Personalizar Sistema"): públicas, com cache longo (o nome muda a cada envio).
  app.use("/api/v1/app-theme/files", themeFiles);

  // Sessões de players white-label têm limite próprio por token (não por IP público compartilhado).
  app.use("/api/v1/player-apps", whiteLabelPublic);
  // WhatsApp (Evolution API): webhook das mensagens, autenticado pelo segredo na URL; fora do limitador por IP.
  app.use("/api/v1/whatsapp/webhook", whatsappWebhook);
  app.use("/api/v1/whatsapp/pix", whatsappPix);
  app.use("/api/v1/client/tv-messages",clientMessages);
  app.use("/api/v1/client/messages", clientMessages);
  // Renovação pelo app (TV): limite por aparelho; o QR em PNG é público com chave aleatória.
  app.use("/api/v1/client/renew", appRenewRoutes);
  // App (TVs): limite por aparelho (token), antes do limitador global por IP.
  app.use("/api/v1/client", clientLimiter, clientRoutes);
  app.use("/api/v1/msx", msxNoHsts, clientLimiter, msxRoutes);
  app.use(apiLimiter);
  // Notificar após respostas bem-sucedidas; o convite público também cria uma parceria.
  app.use((req, res, next) => {
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
    const completesPartnerInvite = req.method === "POST" && req.path === "/api/v1/auth/partner-invite/complete";
    if (!completesPartnerInvite && !/^\/api\/v1\/(admin|partner|content-partner|revenda-pro)\//.test(req.path)) return next();
    if (req.path.startsWith("/api/v1/admin/backup")) return next(); // não muda nada que as telas mostrem, e o envio vem em centenas de pedaços
    res.on("finish", () => {
      if (res.statusCode >= 200 && res.statusCode < 300 && (req.user || completesPartnerInvite)) {
        const isPartner = req.user?.role === "partner";
        const segments = req.path.split("/").filter(Boolean);
        const area = completesPartnerInvite ? "partners" : segments[3] || "data";  // /api/v1/admin/devices => devices
        const topic = area === "app-downloads" ? "downloads" : area;
        // Ações de um Admin delegado nunca anunciam mudanças a outras redes.
        // `networkOwnerId` vem da sessão, não de parâmetros da requisição.
        if (req.user?.role === "admin" && area === "workspace") {
          broadcastChange({ ownerAdminId: req.networkOwnerId, topic: segments[4] === "devices" ? "devices" : "workspace" });
          return;
        }
        // Em operações da plataforma, apenas administradores recebem atualização global.
        // Parceiros só recebem eventos associados ao seu próprio cadastro.
        const modifiedPartner = !isPartner && area === "partners" &&
          /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(segments[4] || "") ? segments[4] : null;
        invalidateDashboardCache();
        broadcastChange({ partnerId: isPartner ? req.user.partnerId : modifiedPartner, topic });
        const deviceChange = classifyDeviceChange(req.path, req.method);
        // Aviso às TVs SEMPRE restrito ao dono da mudança: edição de um parceiro não acorda as TVs dos outros.
        // (Antes, qualquer edição de parceiro/código enviava aviso global a TODAS as TVs: revoada de requisições.)
        if (deviceChange) broadcastDeviceHint({ ...deviceChange, partnerId: deviceChange.partnerId ?? (isPartner ? req.user.partnerId : modifiedPartner) ?? null });
      }
    });
    next();
  });

  // Loja Delta TV: lista pública (fica antes do modo manutenção: a loja continua no ar).
  app.use("/api/v1/store", storePublic);
  app.get('/api/v1/platform',async(_req,res)=>res.set('Cache-Control','no-store').json(await publicControls()));
  app.use(maintenanceGate);
  app.get("/health", (_req, res) => res.json({ ok: true }));
  app.use("/pair", pairingRoutes);
  app.use("/ativar", tvLinkRoutes);
  app.use("/api/v1/public/client-apps", clientAppPublicRouter);

  app.use("/api/v1/app-installation", authenticate, installationRoutes);
  app.use("/api/v1/tv-messages", panelMessages);
  app.use("/api/v1/auth", authRoutes);
  app.use("/api/v1/content-partner", contentPartnerRoutes);
  app.use("/api/v1/admin", adminRoutes);
  app.use("/api/v1/partner", portalRoutes);
  // Logo do painel da revenda: pública (aparece para a rede dela) e com versão no endereço, então pode ficar em cache.
  app.get("/api/v1/revenda-pro/brand/:id/logo", async (req, res, next) => {
    try {
      if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(404).end();
      const img = await brandLogo(req.params.id);
      if (!img) return res.status(404).end();
      res.set({ "Content-Type": img.type, "Cache-Control": "public, max-age=2592000, immutable", "Cross-Origin-Resource-Policy": "cross-origin" });
      res.send(img.body);
    } catch (e) { next(e); }
  });
  app.use("/api/v1/revenda-pro", revendaRoutes);
  app.use("/api/v1/device-access", deviceAccessRoutes);
  app.use("/api/v1/webhooks/payments", webhookRoutes);
  app.use("/api/v1/webhooks/pix", pixWebhookRoutes);
  app.use("/api/v1/webhooks/master-pix", webhookMasterPixRouter);
  app.use("/api/v1/webhooks/portal-sales", portalSalesWebhook);
  app.use("/api/v1/webhooks/network-finance", networkFinanceWebhooks);
  app.use("/api/v1/webhooks/revenda-pro", revendaProWebhooks);

  app.use((_req, _res, next) => next(new AppError(404, "NOT_FOUND", "Rota não encontrada.")));
  app.use(errorHandler);
  return app;
}
