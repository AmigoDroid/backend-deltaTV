import crypto from "node:crypto";
import rateLimit from "express-rate-limit";
import { AppError } from "../shared/errors.js";
import { env } from "../config/env.js";

export function requestContext(req, res, next) {
  req.id = crypto.randomUUID();
  res.setHeader("X-Request-Id", req.id);
  const start = Date.now();
  res.on("finish", () => {
    // Loga só o caminho (a query pode conter tokens de reprodução).
    // Credenciais/tokens que viajam no caminho (JWT, blob cifrado do HLS) são mascarados.
    const safePath = req.originalUrl.split("?")[0]
      .replace(/[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, ":token")
      .replace(/\/_?hls\/.*$/, "/hls/:blob")
      .replace(/\/(live|movie|series)\/[^/]+\/[^/]+\//, "/$1/:user/:pass/")
      .replace(/(\/whatsapp\/(?:webhook|pix)\/[0-9a-f-]{36})\/[^/]+/i, "$1/:secret")
      .replace(/^\/ativar\/[\w-]{22}/, "/ativar/:link");
    // Não escrever no stdout milhares de linhas por minuto para heartbeats e
    // mídia bem-sucedida. Erros e chamadas lentas continuam observáveis.
    const elapsed = Date.now() - start;
    const heartbeat = safePath.startsWith("/api/v1/client/heartbeat");
    const normalLongPoll = req.method === "GET" && safePath === "/api/v1/client/heartbeat/realtime/poll";
    const media = safePath.startsWith("/api/v1/play") || /^\/(?:live|movie|series)\//.test(safePath);
    const routineClient = /^\/api\/v1\/client\/(?:catalog\/|xtream(?:\/|$)|resources(?:\/|$)|status(?:\/|$))/.test(safePath);
    if (res.statusCode >= 400 || (elapsed >= (normalLongPoll ? 55000 : 3000)) || (!heartbeat && !media && !routineClient) || process.env.REQUEST_LOG_ALL === "true") {
      console.log(`[${req.id}] ${req.method} ${safePath} ${res.statusCode} ${elapsed}ms`);
    }
  });
  next();
}

const limiter = (windowMs, limit, keyGenerator) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    skip: () => env.rateLimitDisabled,
    ...(keyGenerator ? { keyGenerator, validate: false } : {}),
    handler: (_req, _res, next) => next(new AppError(429, "RATE_LIMITED", "Muitas requisições. Aguarde e tente novamente.")),
  });

export const apiLimiter = limiter(60_000, 600);
// Rotas do APLICATIVO (/api/v1/client/*: status, listas, catálogo paginado, xtream, resources...).
// Antes dividiam o limite global de 600/min POR IP: com CGNAT (centenas de TVs no mesmo IP público) o servidor
// devolvia 429 para todo mundo. Agora o limite é POR APARELHO (token). Sem token (ativação/refresh) mantém o limite por IP,
// e esses endpoints continuam com os limitadores específicos próprios (activation*, refresh, deviceKey...).
export const clientLimiter = rateLimit({
  windowMs: 60_000,
  limit: (req) => ((req.get("authorization") || "").length > 20 ? 300 : 600),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skip: () => env.rateLimitDisabled,
  keyGenerator: (req) => {
    const bearer = (req.get("authorization") || "").slice(-64);
    return bearer.length > 20 ? `client:${bearer}` : `clientip:${req.ip}`;
  },
  validate: false,
  handler: (_req, res, next) => {
    res.set("Retry-After", String(30 + Math.floor(Math.random() * 30)));
    next(new AppError(429, "RATE_LIMITED", "Muitas requisições. Aguarde e tente novamente."));
  },
});
// Rota espelho (players Xtream) e gateway de reprodução: playlists HLS geram requisições contínuas, por isso o limite
// é bem maior e é por credencial (token), não por IP (várias TVs atrás do mesmo NAT).
const JWT_SEG = /[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/;
export const mirrorLimiter = limiter(60_000, 3000, (req) => {
  const k = req.query?.username ?? req.query?.t ?? req.path.match(JWT_SEG)?.[0];
  return `mirror:${typeof k === "string" && k ? k.slice(-64) : req.ip}`;
});
export const loginLimiter = limiter(15 * 60_000, 10);
// Cadastro público de revendedor: poucas tentativas por hora por IP (cada uma gera um registro e um hash de senha).
export const signupLimiter = limiter(60 * 60_000, 5);
// Verificar convites não deve consumir tentativas de login nem de conclusão de cadastro.
// Cada limiter cria sua própria store por IP; 3 cadastros legítimos continuam possíveis.
export const inviteVerifyLimiter = limiter(15 * 60_000, 30);
export const inviteCompleteLimiter = limiter(60 * 60_000, 10);
// Senha: impedir abuso de SMTP, tentativas de enumeração e força bruta dos tokens.
export const passwordResetRequestLimiter = limiter(60 * 60_000, 5);
export const passwordResetCompleteLimiter = limiter(15 * 60_000, 12);
export const passwordResetSendLimiter = limiter(60 * 60_000, 5, (req) => `pwdreset:${req.user?.id ?? req.ip}`);
export const profileSensitiveLimiter = limiter(15 * 60_000, 8, (req) => `profilesec:${req.user?.id ?? req.ip}`);
// Ativação: limita por IP e também por MAC (impede varredura de códigos por dispositivo).
export const activationIpLimiter = limiter(15 * 60_000, 30);
export const activationMacLimiter = limiter(15 * 60_000, 10, (req) => `mac:${String(req.body?.mac ?? "").toUpperCase()}:${req.ip}`);
// Ativação de parceria testa usuário/senha no servidor do provedor: limita por código+IP e por código+usuário,
// para o endpoint não virar uma ferramenta de força bruta contra contas do parceiro.
export const partnerCodeIpLimiter = limiter(15 * 60_000, 20, (req) => `pc:${String(req.body?.code ?? "").toUpperCase()}:${req.ip}`);
export const partnerCredLimiter = limiter(15 * 60_000, 8, (req) => `pu:${String(req.body?.code ?? "").toUpperCase()}:${String(req.body?.username ?? "").toLowerCase()}`);
export const codeCheckLimiter = limiter(60_000, 30);
export const refreshLimiter = limiter(60_000, 60);
export const webhookLimiter = limiter(60_000, 120);
export const deviceRegistrationLimiter = limiter(15 * 60_000, 20);
// Recuperação por MAC: poucas por hora por MAC (evita que alguém fique derrubando a sessão de uma TV).
export const registerMacLimiter = limiter(60 * 60_000, 12, (req) => `regmac:${String(req.body?.mac ?? "").toUpperCase().replace(/[^0-9A-F]/g, "")}`);
// MSX: o registro vem pelo deviceId (o MAC virtual é calculado no servidor). Mesmo limite por aparelho.
export const msxRegisterLimiter = limiter(60 * 60_000, 12, (req) => `regmsx:${String(req.body?.deviceId ?? "").slice(0, 64)}`);
// Identidade da TV no MSX: uma chamada por abertura do app; por IP (TVs da mesma casa dividem o IP).
export const msxIdentityLimiter = limiter(60 * 60_000, 120, (req) => `idmsx:${req.ip}`);
// Login por chave de 6 dígitos: por IP e por MAC (a chave também se invalida após 5 erros).
export const deviceKeyIpLimiter = limiter(15 * 60_000, 20);
export const deviceKeyMacLimiter = limiter(15 * 60_000, 10, (req) => `dkey:${String(req.body?.mac ?? "").toUpperCase().replace(/[^0-9A-F]/g, "")}`);
export const deviceKeyIssueLimiter = limiter(60 * 60_000, 10, (req) => `dkeyissue:${req.device?.activation?.id ?? req.ip}`);
// Cadastro de lista por link (site público): cada tentativa pode consultar o provedor, então limita por IP e por MAC.
export const listUrlIpLimiter = limiter(15 * 60_000, 20);
export const listUrlMacLimiter = limiter(60 * 60_000, 15, (req) => `listurl:${String(req.body?.mac ?? "").toUpperCase().replace(/[^0-9A-F]/g, "")}`);
// Login do Player Web por código (AB123456): por IP e por código+IP. O espaço de códigos é grande (~5,8e8) e o HMAC fica no servidor.
export const webLoginIpLimiter = limiter(15 * 60_000, 30);
export const webLoginCodeLimiter = limiter(15 * 60_000, 8, (req) => `weblogin:${String(req.body?.code ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "")}:${req.ip}`);
// Link do cliente para ativar a TV: cada tentativa confere a lista no servidor IPTV.
export const tvLinkLimiter = limiter(10 * 60_000, 25);
export const pairingResolveLimiter = limiter(60_000, 30);
export const publicAppReadLimiter = limiter(60_000, 30);
export const publicAppLinkIpLimiter = limiter(15 * 60_000, 12);
export const publicAppLinkMacLimiter = limiter(15 * 60_000, 5, (req) => `applink:${String(req.params?.identifier || "")}:${String(req.body?.mac || "").replace(/[^A-F0-9]/gi, "").toUpperCase()}`);
// Consulta/edição de dispositivo por MAC no painel do revendedor: por usuário (não por IP), contra varredura de MACs.
export const macLookupLimiter = limiter(60_000, 30, (req) => `maclookup:${req.user?.id ?? req.ip}`);
// Estoque de licenças: consulta de destinatário por e-mail (anti-enumeração) e escritas (transferir/aplicar), por usuário.
export const stockLookupLimiter = limiter(60_000, 10, (req) => `stocklookup:${req.user?.id ?? req.ip}`);
export const stockWriteLimiter = limiter(60_000, 20, (req) => `stockwrite:${req.user?.id ?? req.ip}`);
export const macWriteLimiter = limiter(60_000, 20, (req) => `macwrite:${req.user?.id ?? req.ip}`);
// Leitura da lista do painel IPTV: cada uma entra no painel de fora. Separada das ações, para editar vários clientes seguidos.
export const panelReadLimiter = limiter(60_000, 30, (req) => `panelread:${req.user?.id ?? req.ip}`);
// Fotos dos clientes: a tela pergunta de novo a cada poucos segundos enquanto a fila anda.
export const photosLimiter = limiter(60_000, 60, (req) => `waphotos:${req.user?.id ?? req.ip}`);
// Gerador de banner: buscas e imagens do TMDB, por usuário.
export const bannerLimiter = limiter(60_000, 90, (req) => `banner:${req.user?.id ?? req.ip}`);
export const bannerImageLimiter = limiter(60_000, 240, (req) => `bannerimg:${req.user?.id ?? req.ip}`);
export const pairingPollLimiter = limiter(60_000, 60);
// Consulta de atualização do app: uma por abertura do app (TVs da mesma casa dividem o IP).
export const appUpdateLimiter = limiter(60_000, 60);
// Pix: gerar QR Code (cada um chama a API do provedor) e consultar o estado (polling da tela), por usuário.
export const pixCreateLimiter = limiter(60_000, 10, (req) => `pixcreate:${req.user?.id ?? req.ip}`);
export const pixReadLimiter = limiter(60_000, 60, (req) => `pixread:${req.user?.id ?? req.ip}`);
// Compra de licença pelo site (público, sem login): gerar QR chama a API do provedor; polling só consulta o nosso banco/provedor.
export const pixSiteCreateIpLimiter = limiter(15 * 60_000, 10);
export const pixSiteCreateMacLimiter = limiter(60 * 60_000, 8, (req) => `pixsite:${String(req.body?.mac ?? "").toUpperCase().replace(/[^0-9A-F]/g, "")}`);
export const pixSiteReadLimiter = limiter(60_000, 90);
// Cadastro de clientes do revendedor (criar/editar/renovar/excluir): por usuário.
// Ver usuário/senha da lista de um cliente: dado sensível, poucas consultas por minuto por usuário.
export const credentialsViewLimiter = limiter(60_000, 20, (req) => `credview:${req.user?.id ?? req.ip}`);
// Enviar e-mail em massa / teste: poucas vezes por minuto por usuário.
export const mailSendLimiter = limiter(60_000, 6, (req) => `mailsend:${req.user?.id ?? req.ip}`);
export const clientWriteLimiter = limiter(60_000, 60, (req) => `clientwrite:${req.user?.id ?? req.ip}`);
// Heartbeat de presença: poucas chamadas por TV (a cada ~30 s). Chave = token (várias TVs atrás do mesmo NAT não competem).
export const heartbeatLimiter = limiter(60_000, 20, (req) => {
  const bearer = (req.get("authorization") || "").slice(-64);
  // O poll legado não disputa as 20 chamadas/min com comandos, ACK e telemetria.
  const group = req.method === "GET" && req.path === "/realtime/poll" ? "hb-poll" : "hb";
  return `${group}:${bearer || req.ip}`;
});
