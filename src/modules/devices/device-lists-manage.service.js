import { QueryTypes } from "sequelize";
import { sequelize, Activation, Device, License, Partner } from "../../db/models/index.js";
import { AppError, notFound } from "../../shared/errors.js";
import { effectivePartnerStatus } from "../access/access.policy.js";
import { ownership, canRead } from "../connection-audit/service.js";
import { RESELLER_KINDS } from "./device-edit-policy.js";
import * as registration from "./registration.service.js";
import { removeList } from "./reseller-devices.service.js";
import { isLiveLicense, lockedByLicense } from "../stock/stock-license.js";
import { broadcastDeviceHint } from "../../realtime/device-channel.js";
import { broadcastChange } from "../../realtime/socket.js";

/**
 * Gestão das LISTAS de uma TV a partir de um item de "Meus dispositivos" (parceiro e revenda) e a exclusão
 * pedida pelo próprio aplicativo da TV.
 *
 * Regras de segurança:
 *  - o partnerId vem SEMPRE do token (nunca do cliente);
 *  - o item (activationId) precisa pertencer ao parceiro/revenda (mesma regra do controle remoto: dono da ativação
 *    ou dono da licença);
 *  - o painel só enxerga e só remove as listas DELE neste MAC (listas de outros parceiros ficam invisíveis);
 *  - parceiro de conteúdo só adiciona lista de parceria com código DELE; revenda mantém as duas modalidades
 *    (parceria e lista própria), como já ocorre em "Buscar TV por MAC";
 *  - licença vendida em vigor nunca é jogada fora por uma remoção (use "Transferir MAC").
 */

const isReseller = (partner) => RESELLER_KINDS.includes(partner?.kind);

async function context(activationId, partnerId) {
  const owner = await ownership(activationId);
  if (!owner || !partnerId || !canRead(owner, partnerId)) throw notFound("Ativação");
  const partner = await Partner.findByPk(partnerId);
  if (!partner) throw notFound("Parceiro");
  if (effectivePartnerStatus(partner) !== "active") {
    throw new AppError(403, "PARTNER_INACTIVE", "O cadastro não está ativo.");
  }
  const device = await Device.findByPk(owner.device_id);
  if (!device) throw notFound("Dispositivo");
  return { partner, device, reseller: isReseller(partner) };
}

/** Ids das ativações vivas deste aparelho que pertencem ao parceiro/revenda. */
async function ownedIds(deviceId, partnerId) {
  const rows = await sequelize.query(
    `SELECT a.id FROM activations a
       LEFT JOIN licenses g ON g.id = a.granted_license_id
       LEFT JOIN licenses l ON l.id = a.license_id
      WHERE a.device_id = :deviceId AND a.status <> 'revoked'
        AND (a.partner_id = :partnerId OR g.owner_partner_id = :partnerId OR l.owner_partner_id = :partnerId)`,
    { replacements: { deviceId, partnerId }, type: QueryTypes.SELECT },
  );
  return new Set(rows.map((r) => String(r.id)));
}

const safeList = (l) => ({
  activationId: l.activationId, kind: l.kind, status: l.status, listName: l.listName ?? null,
  allowed: l.allowed, configured: l.configured, expiresAt: l.expiresAt ?? null, message: l.message ?? null,
});

/** Listas deste aparelho que o parceiro/revenda pode ver e remover. */
export async function listsForActivation({ activationId, partnerId }) {
  const { device, reseller } = await context(activationId, partnerId);
  const owned = await ownedIds(device.id, partnerId);
  const state = await registration.registeredDeviceById(device.id);
  return {
    deviceId: device.id,
    mac: device.mac,
    allowPlaylistMode: reseller,
    activations: (state.activations ?? []).filter((l) => owned.has(String(l.activationId))).map(safeList),
  };
}

/** Remove UMA lista (`targetActivationId`, ou a do próprio item) sem tocar nas listas de terceiros. */
export async function removeListForActivation({ activationId, partnerId, targetActivationId, actor, reason }) {
  const { device } = await context(activationId, partnerId);
  const targetId = targetActivationId || activationId;
  const owned = await ownedIds(device.id, partnerId);
  if (!owned.has(String(targetId))) throw notFound("Lista");
  const activation = await Activation.findByPk(targetId);
  if (!activation || activation.status === "revoked" || String(activation.deviceId) !== String(device.id)) throw notFound("Lista");
  if (activation.grantedLicenseId && isLiveLicense(await License.findByPk(activation.grantedLicenseId))) throw lockedByLicense();
  const result = await removeList({ device, activation, mac: device.mac, actor, reason });
  if (result.removed) {
    broadcastDeviceHint({ topic: "session", activationId: targetId });
    if (String(targetId) !== String(activationId)) broadcastDeviceHint({ topic: "devices", activationId });
  }
  return result;
}

/** Adiciona (ou atualiza) uma lista na TV do item. Devolve só o necessário: nunca o estado completo do MAC. */
export async function addListForActivation({ activationId, partnerId, input, actor }) {
  const { device, reseller } = await context(activationId, partnerId);
  if (!reseller && input.mode !== "partner") {
    throw new AppError(403, "PARTNER_MODE_ONLY", "Aqui só é possível adicionar listas da sua parceria (código, usuário e senha).");
  }
  const scope = reseller ? { partnerId } : { partnerId, onlyPartnerId: partnerId };
  const result = await registration.configureDeviceByAdmin(device.id, input, actor, scope);
  if (result?.cancelled) return { cancelled: true, message: result.message };
  broadcastDeviceHint({ topic: "devices", activationId });
  return { ok: true, activationId: result?.activationId ?? null };
}

/**
 * A própria TV excluiu uma lista e avisa o servidor. `currentActivation` é a sessão que chamou (qualquer lista do mesmo
 * aparelho serve: o app guarda uma sessão por lista). Só afeta ativações do MESMO dispositivo.
 *  - parceria: revoga a ativação (libera a vaga, apaga credenciais e sessões);
 *  - lista própria (licença + playlist): apaga só a playlist, a licença continua;
 *  - licença vendida em vigor: NÃO revoga (perderia o tempo pago) e avisa a TV com `LICENSE_ACTIVE`.
 */
export async function removeListFromTv({ currentActivation, targetActivationId, meta }) {
  const target = await Activation.findByPk(targetActivationId);
  if (!target || String(target.deviceId) !== String(currentActivation.deviceId)) {
    throw new AppError(404, "LIST_NOT_FOUND", "Lista não encontrada.");
  }
  if (target.status === "revoked") return { removed: true, already: true };
  if (target.grantedLicenseId && isLiveLicense(await License.findByPk(target.grantedLicenseId))) {
    return { removed: false, code: "LICENSE_ACTIVE", message: "A licença desta lista está em vigor; ela continua no servidor." };
  }
  const device = await Device.findByPk(target.deviceId);
  const actor = { type: "device", id: currentActivation.id, ip: meta?.ip ?? null, name: "Aplicativo da TV" };
  const result = await removeList({ device, activation: target, mac: device.mac, actor, reason: "Lista excluída pelo cliente na TV" });
  if (result.removed) {
    broadcastDeviceHint({ topic: "session", activationId: target.id });
    const license = target.licenseId ? await License.findByPk(target.licenseId) : null;
    const ownerIds = new Set([target.partnerId, license?.ownerPartnerId].filter(Boolean).map(String));
    for (const partnerId of ownerIds) broadcastChange({ partnerId, topic: "devices" });
    broadcastChange({ topic: "devices" });
  }
  return result;
}
