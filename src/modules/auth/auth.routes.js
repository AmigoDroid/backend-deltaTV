import { verifyNetworkInvite } from "../distribution/network.routes.js";
import adminNetworkPublicInvite from "../admin-workspaces/network-invite-public.routes.js";
import {publicPortalSalesInvitations} from "../partner-portal-sales/sales.routes.js";
import { Router } from "express";
import { z } from "zod";
import { validate } from "../../shared/validate.js";
import { loginLimiter, refreshLimiter, signupLimiter, inviteVerifyLimiter, inviteCompleteLimiter, passwordResetRequestLimiter, passwordResetCompleteLimiter, passwordResetSendLimiter, profileSensitiveLimiter } from "../../middleware/security.js";
import { authenticate } from "../../middleware/authenticate.js";
import { sequelize, AdminUser } from "../../db/models/index.js";
import { AppError } from "../../shared/errors.js";
import { hashPassword, verifyPassword } from "../../shared/crypto.js";
import { assertPasswordLength } from "../../shared/password-policy.js";
import * as svc from "./auth.service.js";
import history from "./login-history.routes.js";
import profileRoutes from "../profile/profile.routes.js";
import * as resetSvc from "./password-reset.service.js";
import { audit, actorOf } from "../../shared/audit.js";
import { disconnectAdminUser } from "../../realtime/socket.js";
import { registerReseller } from "../partners/reseller-signup.service.js";
import { verifyPreRegistration, completePreRegistration } from "../partners/partner-invite.service.js";

import { verifyInvite, registerByInvite } from "../revenda-pro/invite.service.js";

const router = Router();
router.use("/network-invite", verifyNetworkInvite);
router.use("/admin-network-invite",adminNetworkPublicInvite);
router.use("/portal-sales-invite", publicPortalSalesInvitations);
router.use("/history", history);
router.use("/profile", profileRoutes);
const meta = (req) => ({ ip: req.ip, userAgent: req.get("user-agent") });

router.post(
  "/login", loginLimiter,
  // `audience` separa os dois painéis: o painel admin envia "admin", o portal do revendedor envia "partner".
  // Conta do outro tipo recebe o mesmo erro de senha inválida (não revela que o e-mail existe).
  validate({ body: z.object({ email: z.string().email().max(200), password: z.string().min(1).max(128), audience: z.enum(["admin", "partner", "content_partner"]).optional() }) }),
  async (req, res) => res.json(await svc.login(req.valid.body, meta(req))),
);

// Autocadastro de revendedor (público). O cadastro fica aguardando aprovação do admin. Resposta igual para qualquer e-mail.
const SIGNUP_OK = { ok: true, message: "Cadastro recebido. Você poderá entrar assim que a plataforma aprovar." };
const SIGNUP_INVITED_OK = { ok: true, message: "Cadastro recebido. Com convite válido, o acesso é imediato; caso contrário, confira a situação com o responsável." };
router.post(
  "/register-reseller", signupLimiter,
  validate({ body: z.object({
    name: z.string().trim().min(2).max(160).optional(), contactName: z.string().trim().min(2).max(160),
    email: z.string().trim().email().max(200), phone: z.string().trim().min(8).max(40),
    password: z.string().min(12).max(128),
    inviteToken: z.string().min(32).max(120).regex(/^[A-Za-z0-9_-]+$/).optional(),
    website: z.string().max(200).optional(), // isca anti-robô: campo invisível; se vier preenchido, ignora em silêncio
  }) }),
  async (req, res) => {
    const { website, ...input } = req.valid.body;
    if (!website) await registerReseller(input, meta(req));
    res.status(202).json(req.valid.body.inviteToken ? SIGNUP_INVITED_OK : SIGNUP_OK);
  },
);

// Link de convite do Painel de Revenda (público).
const revendaToken = z.string().regex(/^rv_[A-Za-z0-9_-]{32}$/);
router.post("/revenda-pro/invite/verify", inviteVerifyLimiter, validate({ body: z.object({ token: revendaToken }).strict() }),
  async (req, res) => res.set("Cache-Control", "no-store").json(await verifyInvite(req.valid.body.token)));
router.post("/revenda-pro/invite/register", inviteCompleteLimiter,
  validate({ body: z.object({
    token: revendaToken, contactName: z.string().trim().min(2).max(160), email: z.string().trim().email().max(200),
    phone: z.string().trim().min(8).max(40), password: z.string().min(8).max(128),
    website: z.string().max(200).optional(), // isca anti-robô
  }).strict() }),
  async (req, res) => {
    const { website, ...input } = req.valid.body;
    if (!website) await registerByInvite(input, meta(req));
    res.status(202).json({ ok: true });
  });

// Endpoints públicos: o segredo viaja SOMENTE no corpo POST (nunca no log de URL).
const invitationToken = z.string().min(32).max(100).regex(/^[A-Za-z0-9_-]+$/);
router.post("/partner-invite/verify", inviteVerifyLimiter,
  validate({ body: z.object({ token: invitationToken }).strict() }),
  async (req, res) => res.set("Cache-Control", "no-store").json(await verifyPreRegistration(req.valid.body.token)));
router.post("/partner-invite/complete", inviteCompleteLimiter,
  validate({ body: z.object({
    token: invitationToken, companyName: z.string().trim().min(2).max(160), password: z.string().min(12).max(128),
  }).strict() }),
  async (req, res) => res.set("Cache-Control", "no-store").json(await completePreRegistration(req.valid.body)));

// Compatibilidade para clientes antigos: somente a conta operacional original.
// Não expõe seletor de outras contas nem permite alterar o vínculo pelo cliente.
router.get('/portal-accounts',authenticate,
  validate({query:z.object({q:z.string().trim().max(100).optional(),page:z.coerce.number().int().min(1).default(1)}).strict()}),
  async (req,res)=>{
  res.set('Cache-Control','no-store').json(await svc.portalAccounts(req.user.id,req.sessionId,req.valid.query));
});
router.post('/portal-account/select',authenticate,
  validate({body:z.object({partnerId:z.string().uuid()}).strict()}),
  async (req,res)=>res.set('Cache-Control','no-store').json(
    await svc.switchPortalAccount(req.user.id,req.sessionId,req.valid.body.partnerId,meta(req))));

// Recuperação de senha nos portais de conteúdo e revenda: não revela e-mails cadastrados.
router.post("/password-reset/request", passwordResetRequestLimiter,
  validate({ body: z.object({ email: z.string().trim().email().max(200), audience: z.enum(["content_partner", "reseller"]).default("content_partner") }).strict() }),
  async (req, res) => res.set("Cache-Control", "no-store").status(202).json(await resetSvc.requestPasswordReset(req.valid.body.email, meta(req), req.valid.body.audience)));

router.post("/password-reset/complete", passwordResetCompleteLimiter,
  validate({ body: z.object({ token: z.string().min(32).max(128).regex(/^[A-Za-z0-9_-]+$/), newPassword: z.string().min(8).max(128) }).strict() }),
  async (req, res) => res.set("Cache-Control", "no-store").json(await resetSvc.completePasswordReset(req.valid.body.token, req.valid.body.newPassword, meta(req))));

router.post("/password-reset/send-self", authenticate, passwordResetSendLimiter,
  async (req, res) => {
    if (req.user.role !== "partner") throw new AppError(403, "FORBIDDEN", "Esta opção é exclusiva do portal do parceiro.");
    res.set("Cache-Control", "no-store").status(202).json(await resetSvc.sendPasswordResetToUser(req.user.id, actorOf(req)));
  });

router.post(
  "/refresh", refreshLimiter,
  validate({ body: z.object({ refreshToken: z.string().min(20).max(200) }) }),
  async (req, res) => res.json(await svc.refresh(req.valid.body.refreshToken, meta(req))),
);

router.post(
  "/logout",
  validate({ body: z.object({ refreshToken: z.string().max(200).optional() }) }),
  async (req, res) => {
    await svc.logout(req.valid.body.refreshToken);
    res.status(204).end();
  },
);

router.post('/impersonation/end',authenticate,async(req,res)=>{
 if(!req.impersonationId)throw new AppError(409,'NO_IMPERSONATION','Nenhuma impersonação ativa.');
 const {ImpersonationGrant}=await import('../../db/models/index.js');
 await sequelize.transaction(async transaction=>{await ImpersonationGrant.update({revokedAt:new Date()},{where:{id:req.impersonationId,revokedAt:null},transaction});await audit({actor:actorOf(req),action:'impersonation.end',entityType:'impersonation_grant',entityId:req.impersonationId,transaction})});res.status(204).end();
});
router.get("/me", authenticate, async (req, res) => res.json({ user: req.user }));

router.post(
  "/change-password", authenticate, profileSensitiveLimiter,
  validate({ body: z.object({ currentPassword: z.string().max(128), newPassword: z.string().min(8).max(128) }) }),
  async (req, res) => {
    const passwordHash = await hashPassword(req.valid.body.newPassword);
    await sequelize.transaction(async transaction => {
      const user = await AdminUser.findByPk(req.user.id, { transaction, lock: transaction.LOCK.UPDATE });
      if (user) await assertPasswordLength(user, req.valid.body.newPassword, transaction);
      if (!user || !(await verifyPassword(req.valid.body.currentPassword, user.passwordHash))) {
        throw new AppError(400, "INVALID_CREDENTIALS", "Senha atual incorreta.");
      }
      await user.update({ passwordHash, passwordResetHash: null, passwordResetExpiresAt: null, passwordResetIssuedAt: null }, { transaction });
      await svc.revokeAllSessions(user.id, transaction);
    });
    disconnectAdminUser(req.user.id);
    res.status(204).end();
  },
);

export default router;
