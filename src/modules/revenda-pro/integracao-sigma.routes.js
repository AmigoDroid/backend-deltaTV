/** Integração Sigma residencial. `worker`: chamado pelo PC de casa, com a chave dele. `tela`: chamado pelo Revenda Pro (conta logada). */
import { Router } from "express";
import { z } from "zod";
import { rateLimit } from "express-rate-limit";
import { env } from "../../config/env.js";
import { panelReadLimiter, pairingResolveLimiter } from "../../middleware/security.js";
import { actorOf } from "../../shared/audit.js";
import { AppError } from "../../shared/errors.js";
import { validate } from "../../shared/validate.js";
import { requireFeature } from "../features/features.service.js";
import * as svc from "./integracao-sigma.service.js";

const noStore = (res) => res.set("Cache-Control", "no-store");
const text = (n) => z.string().trim().max(n);
const idParam = z.object({ id: z.string().uuid() });
const url = z.string().max(300).refine((v) => { try { const u = new URL(v); return u.origin === v && (u.protocol === "https:" || (env.allowPrivateSources && u.protocol === "http:")); } catch { return false; } }, "URL inválida.");
const acesso = { url, username: z.string().trim().min(1).max(128), password: z.string().min(1).max(200) };
const autoRenovar = z.boolean(); const cap = z.number().int().min(0).max(500);
const painel = { name: z.string().trim().min(2).max(80), ...acesso, status: z.enum(["ativo", "inativo"]).default("ativo"), executor: text(80).optional(), autoRenovar: autoRenovar.optional(), cap: cap.optional() };
const cliMotivo = z.object({ u: text(128), motivo: text(400) }).partial().strict();
const sync = z.object({
  clientes: z.number().int().max(1_000_000), vencidos: z.number().int().max(1_000_000), fila: z.number().int().max(1_000_000),
  renovados: z.array(text(128)).max(5000), incertos: z.array(cliMotivo).max(5000), falhas: z.array(cliMotivo).max(5000),
  itens: z.array(z.object({ id: z.string().uuid(), r: z.enum(["renovado", "conferir", "falhou", "adiado"]), until: z.number().int().positive().optional(), motivo: text(400).optional() }).strict()).max(500),
}).partial().strict();
const report = z.object({
  document: z.number().int().nullable(), block: text(40).nullable(),
  cap: z.object({ element: z.boolean(), asked: z.number().int().max(999), approved: z.number().int().max(999), refused: text(60).nullable(), unreachable: z.boolean() }).partial(),
  login: z.number().int().nullable(), loginFields: z.array(text(40)).max(20), me: z.number().int().nullable(), sync,
}).partial().strict();

/* ---------- worker (chave própria) ---------- */
export const integracaoWorker = Router();
integracaoWorker.post("/parear", pairingResolveLimiter, validate({ body: z.object({ code: z.string().trim().length(10), computer: text(80) }).strict() }), async (req, res) => noStore(res).json(await svc.pair(req.valid.body)));
integracaoWorker.use(async (req, _res, next) => { req.worker = await svc.workerOf(String(req.headers.authorization || "").replace(/^Bearer\s+/i, "")); next(); });
integracaoWorker.use(rateLimit({ windowMs: 60_000, limit: 240, keyGenerator: (req) => `sigmaworker:${req.worker.id}`, validate: false, skip: () => env.rateLimitDisabled, handler: (_q, _s, next) => next(new AppError(429, "RATE_LIMITED", "Muitas requisições. Aguarde.")) }));
integracaoWorker.post("/sinal", validate({ body: z.object({ estado: z.enum(svc.STATES) }).strict() }), async (req, res) => noStore(res).json(await svc.beat(req.worker, req.valid.body)));
integracaoWorker.post("/tarefa/:id/estado", validate({ params: idParam, body: z.object({ estado: z.enum(svc.ESTADOS), texto: text(400).optional() }).strict() }), async (req, res) => noStore(res).json(await svc.reportEstado(req.worker, req.valid.params.id, req.valid.body)));
integracaoWorker.post("/tarefa/:id/comecar", validate({ params: idParam, body: z.object({ item: z.string().uuid() }).strict() }), async (req, res) => noStore(res).json(await svc.comecar(req.worker, req.valid.params.id, req.valid.body)));
integracaoWorker.post("/tarefa/:id/resultado", validate({ params: idParam, body: z.object({ estado: z.enum(svc.ESTADOS), report: report.optional(), motivo: text(400).optional() }).strict() }), async (req, res) => noStore(res).json(await svc.reportResultado(req.worker, req.valid.params.id, req.valid.body)));

/* ---------- tela (conta logada) ---------- */
export const integracaoTela = Router();
const noImpersonation = (req, _res, next) => next(req.impersonator ? new AppError(403, "NO_IMPERSONATION", "Operação não permitida por impersonação.") : undefined);
integracaoTela.use(requireFeature(svc.FEATURE), noImpersonation);
integracaoTela.get("/", async (req, res) => noStore(res).json(await svc.overview(req.user.partnerId)));
integracaoTela.post("/executores/codigo", panelReadLimiter, async (req, res) => noStore(res).status(201).json(await svc.startPairing(req.user.partnerId, actorOf(req))));
integracaoTela.delete("/executores", async (req, res) => noStore(res).json(await svc.disconnect(req.user.partnerId, actorOf(req))));
integracaoTela.post("/paineis", panelReadLimiter, validate({ body: z.object(painel).strict() }), async (req, res) => noStore(res).status(201).json(await svc.createPanel(req.user.partnerId, req.valid.body, actorOf(req))));
integracaoTela.patch("/paineis/:id", panelReadLimiter, validate({ params: idParam, body: z.object({ name: painel.name, url, username: acesso.username, password: acesso.password, status: z.enum(["ativo", "inativo"]), executor: text(80), autoRenovar, cap }).partial().strict() }), async (req, res) => noStore(res).json(await svc.updatePanel(req.user.partnerId, req.valid.params.id, req.valid.body, actorOf(req))));
integracaoTela.put("/paineis/:id/dns", validate({ params: idParam, body: z.object({ providerId: z.string().uuid(), on: z.boolean() }).strict() }), async (req, res) => noStore(res).json(await svc.linkDns(req.user.partnerId, req.valid.params.id, req.valid.body, actorOf(req))));
integracaoTela.delete("/paineis/:id", validate({ params: idParam }), async (req, res) => noStore(res).json(await svc.deletePanel(req.user.partnerId, req.valid.params.id, actorOf(req))));
integracaoTela.post("/paineis/:id/validar", panelReadLimiter, validate({ params: idParam, body: z.object({ id: z.string().uuid() }).strict() }), async (req, res) => noStore(res).status(202).json(await svc.requestLogin(req.user.partnerId, req.valid.params.id, req.valid.body, actorOf(req))));
integracaoTela.post("/paineis/:id/abrir", panelReadLimiter, validate({ params: idParam }), async (req, res) => noStore(res).json(await svc.abrir(req.user.partnerId, req.valid.params.id, actorOf(req))));
// Sem PC executor: a página entra no Sigma e renova os pagos, um por vez.
integracaoTela.post("/paineis/:id/acesso", panelReadLimiter, validate({ params: idParam }), async (req, res) => noStore(res).json(await svc.acesso(req.user.partnerId, req.valid.params.id, actorOf(req))));
integracaoTela.post("/paineis/:id/fila/pegar", validate({ params: idParam, body: z.object({ auto: z.boolean() }).strict() }), async (req, res) => noStore(res).json(await svc.pegarPago(req.user.partnerId, req.valid.params.id, req.valid.body)));
integracaoTela.post("/fila/:id/decidir", validate({ params: idParam, body: z.object({ acao: z.enum(["feito", "renovar"]), confirm: z.literal(true) }).strict() }), async (req, res) => noStore(res).json(await svc.decidir(req.user.partnerId, req.valid.params.id, req.valid.body, actorOf(req))));
integracaoTela.post("/fila/:id/resultado", validate({ params: idParam, body: z.object({ vez: z.number().int().min(1).max(1000), r: z.enum(["renovado", "conferir", "falhou", "adiado"]), until: z.number().int().positive().optional(), motivo: text(400).optional() }).strict() }), async (req, res) => noStore(res).json(await svc.fecharPago(req.user.partnerId, req.valid.params.id, req.valid.body)));
integracaoTela.get("/tarefas/:id", validate({ params: idParam }), async (req, res) => noStore(res).json(await svc.task(req.user.partnerId, req.valid.params.id)));
