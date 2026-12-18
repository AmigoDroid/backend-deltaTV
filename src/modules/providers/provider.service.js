import { sequelize, Partner, PartnerProvider } from "../../db/models/index.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { assertPublicUrl } from "../../shared/ssrf.js";
import { probeAccount, xtreamOrigin } from "../xtream/xtream.service.js";
import { DEFAULT_TEMPLATE, buildPlaylistUrl, normalizeBaseUrl, validateTemplate } from "./playlist-url.js";
import { invalidateServerPools } from "../provider-monitor/code-pool.service.js";
import { clearXtreamCache } from "../xtream/xtream.client.js";
import { clearResolutionCache } from "../provider-monitor/resolve.service.js";
import { ProviderHealth } from "../../db/models/index.js";
import { effectiveResources } from "../distribution/network.resources.js";
import { resellerKind, quotaReached } from "../distribution/network.policy.js";

/**
 * Confirma no painel do provedor (API Xtream, player_api.php) que usuário/senha existem e a conta está ativa.
 * Não baixa lista M3U: a resposta tem poucos KB (e o /get.php de vários painéis responde 404 de forma intermitente).
 * @returns {{ok:true}|{ok:false, reason:"invalid"|"unreachable"|"unverified"}}
 */
export async function probeCredentials(provider, credentials) {
  let baseUrl;
  try {
    baseUrl = xtreamOrigin(provider.baseUrl);
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  const r = await probeAccount({ baseUrl, ...credentials });
  return r.ok ? { ok: true } : { ok: false, reason: r.reason };
}

/* ---------- Cadastro de provedores da parceria ---------- */

export const listProviders = (partnerId) =>
  PartnerProvider.findAll({ where: { partnerId, deletedAt: null }, order: [["priority", "ASC"], ["createdAt", "ASC"]] });

async function prepare(input, current) {
  const patch = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.baseUrl !== undefined) {
    const origin = normalizeBaseUrl(input.baseUrl);
    await assertPublicUrl(origin); // SSRF: bloqueia IP privado/localhost/DNS interno
    patch.baseUrl = origin;
  }
  if (input.playlistTemplate !== undefined) patch.playlistTemplate = input.playlistTemplate;
  for (const k of ["deliveryMode", "priority", "status"]) if (input[k] !== undefined) patch[k] = input[k];
  validateTemplate(patch.playlistTemplate ?? current?.playlistTemplate ?? DEFAULT_TEMPLATE, patch.baseUrl ?? current?.baseUrl);
  return patch;
}

/** `max`: teto de servidores da parceria (usado no portal do revendedor, que cadastra os próprios). Admin não passa. */
export async function createProvider(partnerId, input, actor, { max, transaction } = {}) {
  // Prepare URL/SSRF before acquiring the lock so network probes do not hold a DB transaction.
  const patch = await prepare({ playlistTemplate: DEFAULT_TEMPLATE, ...input });
  const insert = async (t) => {
    // A partner row serializes concurrent INSERTs across both reseller and content portals.
    // A zero limit MUST mean zero; never use a truthy check for quotas.
    const owner = await Partner.findByPk(partnerId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!owner) throw notFound("Parceiro");
    let effectiveMax = max ?? null;
    // Painel de Revenda não usa os recursos da rede de licenças (nem a cascata de vencimento do Master).
    if (resellerKind(owner.kind) && !owner.panelPlan) {
      const resources = await effectiveResources(partnerId, t);
      if (!resources.servers.enabled) throw new AppError(403, "NETWORK_RESOURCE_DISABLED", "Seu Master desativou o cadastro de servidores.");
      if (resources.servers.limit !== null) effectiveMax = Math.min(effectiveMax ?? Infinity, resources.servers.limit);
    }
    if (quotaReached(effectiveMax, await PartnerProvider.count({ where: { partnerId, deletedAt: null }, transaction: t }))) {
      throw new AppError(409, "PROVIDER_LIMIT", `Limite de ${effectiveMax} servidores atingido.`);
    }
    const p = await PartnerProvider.create({ partnerId, ...patch }, { transaction: t });
    await audit({ actor, action: "provider.create", entityType: "partner", entityId: partnerId, metadata: { providerId: p.id, baseUrl: p.baseUrl }, transaction: t });
    return p;
  };
  return transaction ? insert(transaction) : sequelize.transaction(insert);
}

export async function updateProvider(partnerId, id, input, actor) {
  const p = await PartnerProvider.findOne({ where: { id, partnerId, deletedAt: null } });
  if (!p) throw notFound("Provedor");
  const patch = await prepare(input, p);
  await p.update(patch);
  await audit({ actor, action: "provider.update", entityType: "partner", entityId: partnerId, metadata: { providerId: id, ...patch } });
  // Modo (proxy/redirect), URL base e status ficam em cache na rota espelho: sem isto a troca só vale após o TTL.
  invalidateServerPools();clearResolutionCache();
  if(patch.baseUrl!==undefined || patch.status!==undefined) {
    await ProviderHealth.update({state:"unknown",failures:0,successes:0,latencyMs:null,lastCheckedAt:null},{where:{providerId:id}});
    // O que a TV já fixou/baixou do endereço antigo deixa de valer: esquece rota fixada e catálogo em cache do servidor
    // e avisa as TVs da conta (WebSocket) para buscar a nova rota na hora, sem esperar o TTL de 60 s do app.
    try {
      await sequelize.query("DELETE FROM device_provider_routes WHERE provider_id=:id", { replacements: { id } });
      clearXtreamCache();
      const { broadcastDeviceHint } = await import("../../realtime/device-channel.js");
      broadcastDeviceHint({ topic: "dns-changed", partnerId });
    } catch (e) { console.warn("[providers] aviso ao trocar DNS:", e.message); }
  }
  return p;
}
