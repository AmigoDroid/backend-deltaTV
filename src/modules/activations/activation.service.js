import { grantNewDeviceTrial } from "../devices/device-trial.service.js";
import { getPlatformSettings } from "../settings/platform-settings.service.js";
import { withHttps } from "../web/web-https.js";
import { Op, UniqueConstraintError } from "sequelize";
import {
  sequelize, License, Plan, Partner, PartnerCode, PartnerProvider, Device, Activation, WebAccess,
} from "../../db/models/index.js";
import { AppError } from "../../shared/errors.js";
import { normalizeMac } from "../../shared/mac.js";
import { hashCode, encryptSecret } from "../../shared/crypto.js";
import { audit } from "../../shared/audit.js";
import { addLicenseMonthsUTC } from "../../shared/dates.js";
import { evaluateAccess } from "../access/access.policy.js";
import { issueSession, overdueSinceFor, denialError, checkActivation, revokeSessionsOf, enforceSessionCap } from "../access/access.service.js";
import { normalizeShortCode, shortCodeProblem } from "../partners/short-code.js";
import { probeCredentials } from "../providers/provider.service.js";
import { sameInstallation } from "../devices/device-identity.js";
import { serversForCode, isCodeServerAllowed, rankedServersForCode } from "../provider-monitor/code-pool.service.js";
import { applyPendingPlaylist } from "../devices/playlist-by-url.service.js";
import { authorizeActivation, termsFor } from "../content-commerce/commerce.service.js";
import { STOCK_KINDS } from "../stock/stock-ledger.js";
import { sellFromStock } from "../stock/stock-license.js";
import { webIssuePolicy } from "../web/issuance-policy.js";
import { bindingForDevice, unavailable } from "../client-apps/client-app.service.js";

const live = { [Op.ne]: "revoked" };
const invalidCode = () => new AppError(404, "INVALID_CODE", "Código inválido.");
// Mesma resposta para código inexistente/revogado/expirado e para usuário/senha recusados:
// não revela quais códigos de parceria existem.
const invalidCredentials = () => new AppError(401, "INVALID_CODE_OR_CREDENTIALS", "Código, usuário ou senha inválidos.");

function installationCheck(activation, installationId) {
  if (activation.installationId && installationId && !sameInstallation(activation.installationId, installationId)) {
    throw new AppError(409, "INSTALLATION_MISMATCH", "Este dispositivo já está ativado em outra instalação.");
  }
}

// Um MAC pode ter várias ativações vivas (uma por parceiro). O installationId é do APARELHO, não da ativação:
// ao criar um novo vínculo, nenhuma ativação viva do mesmo MAC pode pertencer a outra instalação.
async function siblingsInstallationCheck(mac, installationId, transaction) {
  if (!installationId) return;
  const siblings = await Activation.findAll({ where: { mac, status: live }, attributes: ["id", "installationId"], transaction });
  for (const sibling of siblings) installationCheck(sibling, installationId);
}

// Corrida entre escopos (ex.: criação simultânea do mesmo device): reavalia uma vez antes de desistir.
async function withRetry(fn) {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof UniqueConstraintError)) throw e;
    try {
      return await fn();
    } catch (e2) {
      if (e2 instanceof UniqueConstraintError) throw new AppError(409, "MAC_IN_USE", "Este dispositivo já está ativado com este parceiro ou licença.");
      throw e2;
    }
  }
}

const needMac = (raw) => {
  const mac = normalizeMac(raw);
  if (!mac) throw new AppError(400, "INVALID_MAC", "Endereço MAC inválido.");
  return mac;
};

/* ============ Licença individual (código longo e secreto) ============ */

// `licenseId` (em vez de `code`) e `transaction` externa são usados pelo estoque do revendedor: consumir o estoque e
// ativar a licença precisam ser atômicos. Sem transaction externa, abre a própria (comportamento de sempre).
async function activateLicenseOnce({ code, licenseId, mac, installationId, idempotencyKey, meta, transaction }) {
  const run = async (t) => {
    const lock = { transaction: t, lock: t.LOCK.UPDATE };
    const idemKey = idempotencyKey ? `${mac}:${idempotencyKey}`.slice(0, 140) : null;

    const license = licenseId
      ? await License.findByPk(licenseId, lock)
      : await License.findOne({ where: { codeHash: hashCode(code) }, ...lock });
    if (!license) throw invalidCode();
    const plan = await Plan.findByPk(license.planId, { transaction: t });

    // Licença "pending" começa a valer na primeira ativação.
    if (license.status === "pending") {
      const start = new Date();
      await license.update({ status: "active", startsAt: start, expiresAt: addLicenseMonthsUTC(start, plan.durationMonths) }, { transaction: t });
    }

    // Ativações por parceria no mesmo MAC não ocupam este espaço: só a ativação "sem parceiro" (licença individual) conta.
    let activation = await Activation.findOne({ where: { mac, partnerId: null, status: live }, transaction: t });
    let reused = false;
    if (activation) {
      if (activation.licenseId !== license.id) {
        const previous = await License.findByPk(activation.licenseId, { transaction: t });
        if (!previous?.isTrial) throw new AppError(409, "MAC_IN_USE", "Este dispositivo já está ativado em outra licença.");
        installationCheck(activation, installationId);
        const used = await Activation.count({ where: { licenseId: license.id, status: live }, transaction: t });
        if (used >= license.maxDevices) throw new AppError(409, "DEVICE_LIMIT_REACHED", "Limite de dispositivos da licença atingido.");
        await activation.update({ licenseId: license.id }, { transaction: t });
        await previous.update({ status: "cancelled", statusReason: "Substituída por licença paga" }, { transaction: t });
        await audit({ actor: { type: "device", id: activation.id }, action: "device.trial.replaced", entityType: "activation", entityId: activation.id,
          metadata: { mac, previousLicenseId: previous.id, licenseId: license.id }, transaction: t });
      }
      installationCheck(activation, installationId);
      reused = true;
    } else if (idemKey) {
      const prev = await Activation.findOne({ where: { idempotencyKey: idemKey }, transaction: t });
      if (prev && prev.status !== "revoked" && prev.licenseId === license.id) activation = prev;
    }

    await license.reload({ transaction: t });
    const decision = evaluateAccess({ activation: activation ?? { status: "active" }, license });
    if (!decision.allowed) throw denialError(decision);

    if (!activation) {
      const used = await Activation.count({ where: { licenseId: license.id, status: live }, transaction: t });
      if (used >= license.maxDevices) throw new AppError(409, "DEVICE_LIMIT_REACHED", "Limite de dispositivos da licença atingido.");
      await siblingsInstallationCheck(mac, installationId, t);
      const [device, created] = await Device.findOrCreate({ where: { mac }, defaults: { mac }, transaction: t });
      await device.update({ lastInstallationId: installationId ?? null, lastSeenAt: new Date() }, { transaction: t });
      await grantNewDeviceTrial(device, created, { transaction: t, installationId, paid: true });
      activation = await Activation.create(
        { deviceId: device.id, mac, installationId: installationId ?? null, licenseId: license.id, idempotencyKey: idemKey },
        { transaction: t },
      );
    } else if (!activation.installationId && installationId) {
      await activation.update({ installationId }, { transaction: t });
    }

    // Lista por link enviada pelo site antes de a licença existir: passa a valer agora.
    await applyPendingPlaylist(activation, t);

    const session = await issueSession(activation, meta, t);
    await audit({
      actor: { type: "device", id: activation.id, ip: meta.ip }, action: reused ? "activation.reuse" : "activation.create",
      entityType: "activation", entityId: activation.id, metadata: { kind: "license", mac, licenseId: license.id }, transaction: t,
    });
    return { activation, session, reused, expiresAt: decision.expiresAt };
  };
  return transaction ? run(transaction) : sequelize.transaction(run);
}

export const activateLicense = (input) => {
  const mac = needMac(input.mac);
  return withRetry(() => activateLicenseOnce({ ...input, mac }));
};

/** Ativa uma licença JÁ criada (estoque do revendedor) dentro da transação do chamador. Sem retry interno (a transação é dele). */
export const activateLicenseById = ({ licenseId, mac, installationId, meta, transaction }) =>
  activateLicenseOnce({ licenseId, mac: needMac(mac), installationId, meta, transaction });

/* ============ Parceria: código curto + usuário/senha do provedor ============ */

async function activatePartnerOnce({ codeId, partnerId, provider, credentialsEnc, mac, installationId, idempotencyKey, meta, webIssuerPartnerId=null, restoreClaim=null }) {
  return sequelize.transaction(async (t) => {
    const lock = { transaction: t, lock: t.LOCK.UPDATE };
    const idemKey = idempotencyKey ? `${mac}:${idempotencyKey}`.slice(0, 140) : null;

    // Estado reavaliado SOB TRAVA (a fase 1 foi só uma triagem barata).
    const partner = await Partner.findByPk(partnerId, lock);
    const code = await PartnerCode.findByPk(codeId, lock);
    const deviceBound = await Device.findOne({ where: { mac }, transaction: t });
    if (deviceBound?.clientAppId) {
      const binding = await bindingForDevice(deviceBound, { transaction: t });
      if (String(binding.partner.id) !== String(partnerId)) throw unavailable();
    }
    if (!partner || !code || code.partnerId !== partner.id) throw invalidCredentials();
    if (code.status !== "active" || (code.expiresAt && code.expiresAt <= new Date())) throw invalidCredentials();
    if(webIssuerPartnerId){
      const issuer=await Partner.findByPk(webIssuerPartnerId,lock);
      const terms=webIssuerPartnerId===partner.id?null:await termsFor(partner.id,t);
      if(!webIssuePolicy({issuer,owner:partner,code,terms}).allowed)
        throw new AppError(403,"WEB_ISSUANCE_UNAVAILABLE","A emissão foi desabilitada durante a ativação.");
    }
    if (restoreClaim) {
      // Check inside the charge transaction, with a row lock: an expired worker
      // cannot charge or activate a code after a new attempt has taken ownership.
      const webAccess = await WebAccess.findByPk(restoreClaim.id, { transaction: t, lock: t.LOCK.UPDATE });
      const webDevice = webAccess && await Device.findByPk(webAccess.deviceId, { transaction: t });
      if (!webAccess || webAccess.status !== "pending" || webAccess.statusReason !== restoreClaim.claim ||
          !webDevice || webDevice.mac !== mac)
        throw new AppError(409, "RESTORE_CLAIM_LOST", "Recuperação substituída; nenhuma cobrança foi realizada.");
      // Um acesso Web representa uma única lista. Nunca reutilize nem modifique
      // uma ativação de outro conteúdo já existente neste MAC virtual.
      const conflicting = await Activation.findOne({ where: { deviceId: webAccess.deviceId,
        status: live, [Op.or]: [{ providerId: { [Op.ne]: null } }, { playlistUrlEnc: { [Op.ne]: null } }] },
        transaction: t });
      if (conflicting)
        throw new AppError(409, "WEB_RESTORE_LIST_CONFLICT", "O dispositivo web já tem outra lista ativa. Resolva o vínculo antes de recuperar o código.");
    }
    // O código aponta para um servidor: se o admin o trocou depois da triagem, a validação das credenciais ficou velha.
    if (!(await isCodeServerAllowed(code,provider.id,t))) throw invalidCredentials();

    // Um MAC pode ter VÁRIOS parceiros: a ativação procurada é a deste MAC COM ESTE parceiro. As ativações dos
    // outros parceiros no mesmo MAC não são tocadas (antes, ativar outro parceiro substituía a ativação existente).
    let activation = await Activation.findOne({ where: { mac, partnerId: partner.id, status: live }, ...lock });
    const previousCodeId = activation?.partnerCodeId ?? null;
    let reused = false;
    if (activation) {
      installationCheck(activation, installationId);
      // Mesmo parceiro de novo (ex.: troca de usuário/senha ou de código): atualiza a configuração desta ativação.
      reused = true;
    } else if (idemKey) {
      const prev = await Activation.findOne({ where: { idempotencyKey: idemKey }, transaction: t });
      if (prev && prev.status !== "revoked" && prev.partnerId === partner.id) { activation = prev; reused = true; }
    }

    // Código de REVENDEDOR atrelado a uma licença do estoque dele: ativar o dispositivo gasta 1 licença daquela duração e a
    // aplica a este cliente (o prazo conta desde agora). Reativar com o mesmo parceiro NÃO gasta outra enquanto a
    // licença do cliente estiver em vigor; só quando ela já venceu (aí é uma renovação, contada a partir de agora).
    // Troca entre códigos também respeita o limite: a vaga do código antigo não vale no novo.
    if (code.maxActivations !== null && (!activation || activation.partnerCodeId !== code.id)) {
      const usedByCode = await Activation.count({where:{partnerCodeId:code.id,status:live},transaction:t});
      if(usedByCode >= code.maxActivations)throw new AppError(409,"CODE_LIMIT_REACHED","Limite de ativações deste código atingido.");
    }

    const months = code.licenseMonths && STOCK_KINDS.includes(partner.kind) ? code.licenseMonths : null;
    const granted = activation?.grantedLicenseId ? await License.findByPk(activation.grantedLicenseId, lock) : null;
    const sell = !!months && (!granted || (granted.status === "active" && !!granted.expiresAt && granted.expiresAt <= new Date()));

    const overdueSince = await overdueSinceFor(partner.id, t);
    const decision = granted && !sell
      ? evaluateAccess({ activation, grantedLicense: granted, partner })
      : evaluateAccess({ activation: activation ?? { status: "active" }, partner, overdueSince });
    if (!decision.allowed) throw denialError(decision);

    if (!activation) {
      const used = await Activation.count({ where: { partnerId: partner.id, status: live }, transaction: t });
      const contract=await termsFor(partner.id,t);
      if (contract.mode==="legacy" && partner.deviceLimit !== null && used >= partner.deviceLimit) {
        throw new AppError(409, "DEVICE_LIMIT_REACHED", "Limite de dispositivos atingido.");
      }
      await siblingsInstallationCheck(mac, installationId, t);
      const [device, created] = await Device.findOrCreate({ where: { mac }, defaults: { mac }, transaction: t });
      await device.update({ lastInstallationId: installationId ?? null, lastSeenAt: new Date() }, { transaction: t });
      if (!device.clientAppId) await grantNewDeviceTrial(device, created, { transaction: t, installationId });
      activation = await Activation.create(
        {
          deviceId: device.id, mac, installationId: installationId ?? null, partnerId: partner.id, partnerCodeId: code.id,
          providerId: provider.id, credentialsEnc, idempotencyKey: idemKey,
        },
        { transaction: t },
      );
    } else {
      // Reativação com o mesmo parceiro: mantém a ativação e substitui código/provedor/credenciais.
      await activation.update(
        {
          licenseId: null,
          partnerCodeId: code.id,
          providerId: provider.id,
          credentialsEnc,
          playlistName: null,
          playlistUrlEnc: null,
          ...(activation.installationId || !installationId ? {} : { installationId }),
        },
        { transaction: t },
      );
    }

    // Contrato de conteúdo e saldo do código: atômicos com a ativação; falha desfaz todo o vínculo.
    await authorizeActivation(t,{partner,code,activation,isNew:!reused,previousCodeId});

    let expiresAt = decision.expiresAt;
    let soldLicenseId = null;
    if (sell) {
      try {
        const sale = await sellFromStock(t, {
          partner, months, deviceId: activation.deviceId, activationId: activation.id, renew: granted,
          note: `${granted ? "Renovação" : "Ativação"} pelo código ${code.code}`,
        });
        await activation.update({ grantedLicenseId: sale.license.id }, { transaction: t });
        expiresAt = sale.expiresAt;
        soldLicenseId = sale.license.id;
      } catch (e) {
        // Sem saldo: a transação inteira desfaz (nenhum vínculo fica criado). Mensagem neutra: serve ao cliente na TV e ao revendedor no painel.
        if (e instanceof AppError && e.code === "INSUFFICIENT_STOCK") {
          throw new AppError(409, "LICENSE_UNAVAILABLE", "Não há licença disponível para este código no momento. Contate seu fornecedor.");
        }
        throw e;
      }
    }

    const otherLive = await Activation.count({ where: { mac, status: live, id: { [Op.ne]: activation.id } }, transaction: t });
    const session = await issueSession(activation, meta, t);
    await audit({
      actor: { type: "device", id: activation.id, ip: meta.ip }, action: reused ? "activation.reuse" : "activation.create",
      entityType: "activation", entityId: activation.id,
      metadata: { kind: "partner", mac, partnerId: partner.id, providerId: provider.id, otherLiveActivationsOnMac: otherLive, ...(soldLicenseId ? { soldLicenseId, licenseMonths: months } : {}) }, transaction: t,
    });
    return { activation, session, reused, expiresAt };
  });
}

export async function preparePartnerActivation({ code, username, password, web = false }) {
  // ---- Fase 1 (sem travas): triagem + validação das credenciais no provedor (rede lenta) ----
  const shortCode = normalizeShortCode(code);
  const pc = shortCodeProblem(shortCode) ? null : await PartnerCode.findOne({ where: { code: shortCode } });
  if (!pc || pc.status !== "active" || (pc.expiresAt && pc.expiresAt <= new Date())) throw invalidCredentials();

  const partner = await Partner.findByPk(pc.partnerId);
  const pre = evaluateAccess({ activation: { status: "active" }, partner, overdueSince: await overdueSinceFor(partner.id) });
  if (!pre.allowed) throw denialError(pre);

  // Pool EXCLUSIVO do código. Sem pool, mantém comportamento seguro do servidor principal.
  // Quando o monitor está habilitado, experimenta primeiro o servidor saudável de menor latência.
  const providers = process.env.PROVIDER_MONITOR_ENABLED === "true"
    ? await rankedServersForCode(pc) : await serversForCode(pc);
  if (providers.length === 0) throw new AppError(503, "PROVIDER_NOT_CONFIGURED", "Serviço indisponível. Contate seu fornecedor.");

  const useHttps = web && (await getPlatformSettings()).web.autoHttps;
  let chosen = null;
  let refused = false;
  let unverified = null; // painel que bloqueou a checagem do servidor (401/403 sem corpo): senha não provada errada
  // Tentar também os servidores posteriores ao quarto, com limite de oito consultas por login.
  for (const p of providers.slice(0, 8)) {
    const probeProvider = useHttps ? { ...(p.toJSON ? p.toJSON() : p), baseUrl: withHttps(p.baseUrl) } : p;
    const r = await probeCredentials(probeProvider, { username, password });
    if (r.ok) { chosen = p; break; }
    if (r.reason === "invalid") refused = true;
    else if (r.reason === "unverified") unverified ??= p;
  }
  if (!chosen && unverified) {
    // O servidor não consegue validar (IP bloqueado pelo painel), mas a TV consegue falar com ele: guarda as credenciais
    // e deixa o app validar. Se estiverem erradas, a TV/painel recusa.
    console.warn(`[activation] credenciais NÃO verificadas no provedor ${unverified.id} (painel bloqueou o servidor).`);
    chosen = unverified;
  }
  if (!chosen) {
    if (refused) throw invalidCredentials();
    throw new AppError(502, "PROVIDER_UNREACHABLE", "Não foi possível validar com o servidor do provedor. Tente novamente.");
  }

  return { pc, partner, provider: chosen, username, credentialsEnc: encryptSecret(JSON.stringify({ username, password })) };
}

/** Fase 2 com credenciais já validadas por preparePartnerActivation (evita validar duas vezes no provedor). */
export function activatePrepared({ prepared, mac: rawMac, installationId, idempotencyKey, meta, webIssuerPartnerId=null, restoreClaim=null }) {
  const mac = needMac(rawMac);
  return withRetry(() => activatePartnerOnce({
    codeId: prepared.pc.id, partnerId: prepared.partner.id, provider: prepared.provider,
    credentialsEnc: prepared.credentialsEnc, mac, installationId, idempotencyKey, meta, webIssuerPartnerId, restoreClaim,
  }));
}

export async function partnerCodeForBinding(binding) {
  const code = await PartnerCode.findByPk(binding.link.partnerCodeId);
  if (!code || code.partnerId !== binding.partner.id || code.status !== 'active') throw unavailable();
  return code.code;
}

/** O próprio cliente entrou com um teste do WhatsApp? Cria a ficha, para ele poder pagar e continuar. Nunca impede a TV de entrar. */
export const noteTrial = (prepared, mac) => import("../whatsapp/trial-buy.service.js")
  .then((m) => m.onTvActivated({ partnerId: prepared.partner.id, mac, username: prepared.username })).catch((e) => console.warn("[teste] ficha:", e.message));

export async function activatePartner({ code, username, password, mac: rawMac, installationId, idempotencyKey, meta }) {
  const mac = needMac(rawMac);
  const prepared = await preparePartnerActivation({ code, username, password });
  // ---- Fase 2 (transação curta, com travas) ----
  const out = await activatePrepared({ prepared, mac, installationId, idempotencyKey, meta });
  await noteTrial(prepared, mac);
  return out;
}

/* ============ Outras listas do mesmo dispositivo ============ */

/**
 * Sessão para OUTRA lista (ativação) do MESMO dispositivo, a partir de uma sessão válida dele.
 * Um MAC pode ter vários parceiros e cada ativação tem as suas próprias sessões; assim a TV que acabou de ganhar
 * um novo parceiro (adicionado pelo painel) obtém o acesso a ele sem refazer o pareamento.
 * Só vale entre ativações do mesmo dispositivo e da mesma instalação; 404 igual para lista inexistente, revogada ou alheia.
 */
export async function issueSiblingSession({ currentActivation, targetActivationId, installationId, meta }) {
  return sequelize.transaction(async (t) => {
    const target = await Activation.findByPk(targetActivationId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!target || target.status === "revoked" || target.deviceId !== currentActivation.deviceId) {
      throw new AppError(404, "LIST_NOT_FOUND", "Lista não encontrada.");
    }
    const device = await Device.findByPk(target.deviceId, { transaction: t });
    const bound = await bindingForDevice(device, { transaction: t });
    if (bound && String(target.partnerId) !== String(bound.partner.id)) throw unavailable();
    const mismatch = (a, b) => a && b && !sameInstallation(a, b);
    if (mismatch(target.installationId, installationId) || mismatch(target.installationId, currentActivation.installationId)) {
      throw new AppError(403, "INSTALLATION_MISMATCH", "Instalação não reconhecida.");
    }
    const { decision } = await checkActivation(target.id, { transaction: t });
    if (!decision.allowed) throw denialError(decision);
    await enforceSessionCap(target.id, t);
    const session = await issueSession(target, meta, t);
    await audit({
      actor: { type: "device", id: currentActivation.id, ip: meta.ip }, action: "activation.sibling_session",
      entityType: "activation", entityId: target.id, metadata: { fromActivationId: currentActivation.id, deviceId: target.deviceId }, transaction: t,
    });
    return { activation: target, session, expiresAt: decision.expiresAt };
  });
}

/* ============ Migração legada e desativação pelo próprio dispositivo ============ */

export async function claimLegacy({ mac: rawMac, installationId, meta }) {
  const mac = needMac(rawMac);
  return sequelize.transaction(async (t) => {
    const activation = await Activation.findOne({
      where: { mac, status: live, claimPending: true }, transaction: t, lock: t.LOCK.UPDATE,
    });
    if (!activation) throw new AppError(404, "NOTHING_TO_CLAIM", "Nenhuma ativação pendente para este dispositivo.");
    const legacyDevice = await Device.findByPk(activation.deviceId, { transaction: t });
    if (legacyDevice?.clientAppId) throw unavailable();
    await activation.update({ installationId, claimPending: false }, { transaction: t });
    const { decision } = await checkActivation(activation.id, { transaction: t });
    if (!decision.allowed) throw denialError(decision);
    const session = await issueSession(activation, meta, t);
    await audit({ actor: { type: "device", id: activation.id, ip: meta.ip }, action: "activation.claim", entityType: "activation", entityId: activation.id, transaction: t });
    return { activation, session, expiresAt: decision.expiresAt };
  });
}

// O próprio dispositivo remove a sua ativação (libera a vaga e apaga as credenciais guardadas).
export async function deactivateSelf(activationId, meta) {
  return sequelize.transaction(async (t) => {
    const activation = await Activation.findByPk(activationId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!activation || activation.status === "revoked") return;
    await activation.update(
      { status: "revoked", revokedAt: new Date(), statusReason: "Removida pelo dispositivo", credentialsEnc: null },
      { transaction: t },
    );
    await revokeSessionsOf(activation.id, t);
    await audit({ actor: { type: "device", id: activation.id, ip: meta.ip }, action: "activation.self_revoke", entityType: "activation", entityId: activation.id, transaction: t });
  });
}
