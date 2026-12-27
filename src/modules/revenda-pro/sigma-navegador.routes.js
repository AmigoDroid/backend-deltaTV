/** Sigma no navegador do administrador. `programa`: chamado pelo programa local, com a chave dele. `tela`: chamado pelo Revenda Pro. */
import { Router } from "express";
import { z } from "zod";
import { rateLimit } from "express-rate-limit";
import { env } from "../../config/env.js";
import { panelReadLimiter, pairingResolveLimiter } from "../../middleware/security.js";
import { actorOf } from "../../shared/audit.js";
import { AppError } from "../../shared/errors.js";
import { validate } from "../../shared/validate.js";
import * as svc from "./sigma-navegador.service.js";

const noStore = (res) => res.set("Cache-Control", "no-store");
const opId = z.object({ id: z.string().uuid() });
const text = (n) => z.string().trim().max(n);
const username = z.string().trim().min(1).max(128);
const origin = z.string().max(300).refine((v) => { try { const u = new URL(v); return u.origin === v && (u.protocol === "https:" || (env.allowPrivateSources && u.protocol === "http:")); } catch { return false; } }, "Endereço inválido.");

export const sigmaPrograma = Router();
sigmaPrograma.post("/parear", pairingResolveLimiter, validate({ body: z.object({ code: z.string().trim().length(10), origin, computer: text(80) }).strict() }), async (req, res) => noStore(res).json(await svc.pair(req.valid.body)));
sigmaPrograma.use(async (req, _res, next) => { req.browser = await svc.browserOf(String(req.headers.authorization || "").replace(/^Bearer\s+/i, "")); next(); });
sigmaPrograma.use(rateLimit({ windowMs: 60_000, limit: 240, keyGenerator: (req) => `sigma:${req.browser.id}`, validate: false, skip: () => env.rateLimitDisabled, handler: (_q, _s, next) => next(new AppError(429, "RATE_LIMITED", "Muitas requisições. Aguarde.")) }));
sigmaPrograma.post("/sinal", validate({ body: z.object({ state: z.enum(svc.STATES), text: text(400).optional() }).strict() }), async (req, res) => noStore(res).json(await svc.beat(req.browser, req.valid.body)));
// Só os campos que a tela mostra. Na lista, senha, telefone e link da lista não são aceitos nem por engano (strict).
const client = z.object({ username: text(128), name: text(160), until: z.number().int().nullable(), status: text(30), trial: z.boolean(), package: text(160), server: text(160), screens: z.number().int().min(0).max(999) }).strict();
sigmaPrograma.post("/operacoes/:id/partes", validate({ params: opId, body: z.object({ n: z.number().int().min(0).max(199), clients: z.array(client).max(200) }).strict() }), async (req, res) => noStore(res).json(await svc.part(req.browser, req.valid.params.id, req.valid.body)));
sigmaPrograma.post("/operacoes/:id", validate({ params: opId, body: z.union([
  z.object({ ok: z.literal(true), tests: z.array(z.object({ id: text(80), name: text(160), server: text(160) }).strict()).max(200) }).strict(),
  z.object({ ok: z.literal(true), renewed: z.object({ username: text(128), before: z.number().int(), until: z.number().int() }).strict() }).strict(),
  z.object({ ok: z.literal(true), created: z.object({ username: text(128), password: text(128), until: z.number().int().nullable(), package: text(160), server: text(160), screens: z.number().int().min(0).max(999) }).strict() }).strict(),
  z.object({ ok: z.literal(true), packages: z.array(z.object({ id: text(80), name: text(160), server: text(160), screens: z.number().int().min(0).max(999), credits: z.number().min(0).nullable() }).strict()).max(500) }).strict(),
  z.object({ ok: z.literal(true), changed: z.object({ username: text(128) }).strict() }).strict(),
  z.object({ ok: z.literal(true), trial: z.object({ username: text(128), password: text(128), until: z.number().int().nullable(), package: text(160) }).strict() }).strict(),
  z.object({ ok: z.literal(true), parts: z.number().int().min(0).max(200), total: z.number().int().min(0).nullable() }).strict(),
  z.object({ ok: z.literal(false), reason: text(400), unsure: z.boolean().optional() }).strict()]) }), async (req, res) => noStore(res).json(await svc.finish(req.browser, req.valid.params.id, req.valid.body)));

export const sigmaTela = Router();
const noImpersonation = (req, _res, next) => next(req.impersonator ? new AppError(403, "NO_IMPERSONATION", "Operação não permitida por impersonação.") : undefined);
sigmaTela.use(async (req, _res, next) => { if (!(await svc.allowed(req.user.partnerId))) throw new AppError(403, "FEATURE_NOT_AVAILABLE", "Esta novidade ainda não está liberada para a sua conta."); next(); }, noImpersonation);
sigmaTela.get("/", async (req, res) => noStore(res).json(await svc.overview(req.user.partnerId)));
sigmaTela.post("/codigo", panelReadLimiter, async (req, res) => noStore(res).status(201).json(await svc.startPairing(req.user.partnerId, actorOf(req))));
// Acesso salvo a pedido da pessoa. Senha só no corpo do pedido e da resposta, nunca no endereço.
const access = { origin, username };
sigmaTela.put("/acesso", panelReadLimiter, validate({ body: z.object({ ...access, password: z.string().min(1).max(200) }).strict() }), async (req, res) => noStore(res).json(await svc.saveAccess(req.user.partnerId, req.valid.body, actorOf(req))));
sigmaTela.post("/acesso/usar", panelReadLimiter, validate({ body: z.object(access).strict() }), async (req, res) => noStore(res).json(await svc.useAccess(req.user.partnerId, req.valid.body, actorOf(req))));
sigmaTela.delete("/acesso", panelReadLimiter, async (req, res) => noStore(res).json(await svc.forgetAccess(req.user.partnerId, actorOf(req))));
sigmaTela.delete("/", async (req, res) => noStore(res).json(await svc.disconnect(req.user.partnerId, actorOf(req))));
sigmaTela.post("/operacoes", panelReadLimiter, validate({ body: z.discriminatedUnion("kind", [
  z.object({ id: z.string().uuid(), kind: z.enum(["clientes", "testes", "pacotes"]) }).strict(),
  // Mexem no Sigma e podem gastar crédito: exigem a confirmação da tela.
  z.object({ id: z.string().uuid(), kind: z.literal("renovar"), username: z.string().trim().min(1).max(128), packageId: z.string().trim().min(1).max(80).optional(), confirm: z.literal(true), again: z.boolean().default(false) }).strict(),
  z.object({ id: z.string().uuid(), kind: z.literal("teste"), packageId: z.string().trim().min(1).max(80), label: z.string().trim().min(1).max(128), confirm: z.literal(true) }).strict(),
  z.object({ id: z.string().uuid(), kind: z.literal("criar"), username: z.string().trim().regex(/^[\w.@-]{4,64}$/, "Use de 4 a 64 letras, números, ponto, hífen ou @."), packageId: z.string().trim().min(1).max(80), data: z.object({ name: text(120), phone: text(30), notes: text(500) }).strict(), confirm: z.literal(true) }).strict(),
  z.object({ id: z.string().uuid(), kind: z.literal("editar"), username, data: z.object({ patch: z.object({ name: text(120).optional(), phone: text(30).optional(), notes: text(500).optional() }).strict().refine((v) => Object.keys(v).length > 0, "Nada para mudar.") }).strict(), confirm: z.literal(true) }).strict(),
  z.object({ id: z.string().uuid(), kind: z.literal("bloquear"), username, data: z.object({ on: z.boolean() }).strict(), confirm: z.literal(true) }).strict(),
  z.object({ id: z.string().uuid(), kind: z.literal("apagar"), username, confirm: z.literal(true) }).strict()]) }), async (req, res) => noStore(res).status(202).json(await svc.requestOperation(req.user.partnerId, req.valid.body, actorOf(req))));
sigmaTela.get("/operacoes/:id", validate({ params: opId }), async (req, res) => noStore(res).json(await svc.operation(req.user.partnerId, req.valid.params.id)));
