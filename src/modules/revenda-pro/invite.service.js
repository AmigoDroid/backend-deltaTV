import { alertLater } from "../notifications/alerts.service.js";
import crypto from "node:crypto";
import { env } from "../../config/env.js";
import { Partner } from "../../db/models/index.js";
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { sequelize } from "../../db/models/index.js";
import { canInvite } from "./panel.policy.js";
import * as svc from "./revenda-pro.service.js";
import { networkByToken, networkOwner } from "./network.service.js";
import { getPanelSettings } from "./settings.service.js";

/**
 * Link de convite da Revenda Master: quem abre cria a própria conta JÁ na rede dela, como revenda em teste
 * (não gasta crédito). O link é permanente; "gerar novo" invalida o anterior. Vale enquanto o painel de quem convida
 * estiver ativo: em teste, pago ou na carência. Crédito só é preciso para renovar a revenda depois.
 * O prefixo "rv_" diferencia do convite da rede de licenças, que usa a mesma página de cadastro.
 */
const linkFor = (token) => `${env.revendaProUrl}/#cadastro?convite=${token}`;
const newToken = () => `rv_${crypto.randomBytes(24).toString("base64url")}`;
const invalidInvite = () => new AppError(404, "INVITE_INVALID", "Convite inválido ou indisponível.");

async function ownLink(partnerId, { rotate = false } = {}, actor) {
  return sequelize.transaction(async (transaction) => {
    const partner = await svc.loadPanelAccount(partnerId, { transaction, lock: transaction.LOCK.UPDATE });
    svc.assertInviter(partner);
    if (rotate || !partner.panelInviteToken) {
      await partner.update({ panelInviteToken: newToken() }, { transaction });
      if (rotate) await audit({ actor, action: "revenda.invite.rotate", entityType: "partner", entityId: partnerId, transaction });
    }
    return { url: linkFor(partner.panelInviteToken) };
  });
}
export const inviteLink = (partnerId) => ownLink(partnerId);
export const rotateInviteLink = (partnerId, actor) => ownLink(partnerId, { rotate: true }, actor);

/**
 * Dois tipos de link, mesma página de cadastro:
 *  - de uma revenda: a conta nasce na rede dela (um nível abaixo);
 *  - de uma rede (admin ou DeltaTV): a conta nasce como Revenda Master dessa rede.
 */
async function inviter(token) {
  const partner = await Partner.findOne({ where: { panelInviteToken: token } });
  if (partner) {
    if (!canInvite(partner)) throw invalidInvite();
    return { parent: partner, name: partner.name };
  }
  const networkId = await networkByToken(token);
  const owner = networkId && await networkOwner(networkId);
  if (!owner) throw invalidInvite();
  return { owner, name: owner.name };
}
export async function verifyInvite(token) {
  const { name, owner, parent } = await inviter(token);
  const settings = await getPanelSettings((parent ?? owner).ownerAdminId);
  return { masterName: name, role: owner ? "master" : "reseller", trialDays: settings.trialDays, trialLimit: settings.trialClientLimit };
}

/** E-mail já usado NÃO é revelado: a resposta pública é a mesma e nada é criado. */
export async function registerByInvite({ token, contactName, email, phone, password }, meta) {
  const { parent, owner } = await inviter(token);
  const actor = { type: "public", id: null, name: "Link de convite", ip: meta?.ip };
  const account = { name: contactName, email, password, phone, months: 0 };
  try {
    if (parent) {
      await svc.createChild(parent.id, account, actor);
      alertLater(parent.id, { kind: "network", severity: "success", link: "#/revendas",
        title: "Nova revenda pelo seu convite", message: `${String(contactName).trim()} se cadastrou pelo seu link de convite e já está em teste na sua rede.` });
    }
    else await svc.createMaster(account, actor, { ownerAdminId: owner.ownerAdminId, limits: owner.limits });
  } catch (error) {
    if (error.code === "RESELLER_QUOTA_EXCEEDED") throw invalidInvite(); // não expõe o contrato da rede ao público
    if (error.code !== "EMAIL_IN_USE") throw error;
  }
}
