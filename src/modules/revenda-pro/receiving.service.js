/*
 * Recebimentos (Revenda Pro): um lugar só para dizer onde o dinheiro cai.
 *
 *  - Conta principal: recebe dos CLIENTES (renovação pelo WhatsApp, "Cobrar na TV" e renovação pelo app). Toda conta tem.
 *  - Rede: Master também recebe de quem está abaixo (painel e créditos). Pode ser a mesma conta ou outra.
 *
 * Os dois dados continuam onde sempre estiveram (whatsapp_bots e revenda_pro_networks); aqui só se lê, compara e copia no
 * servidor. Conta própria do dono da rede ("Minha conta"): quem está abaixo paga pelo recebimento da rede (Admin ou DeltaTV), então ela
 * não tem conta de rede para configurar e pode usar a da rede também com os clientes. Token e API Key nunca voltam para o navegador, e nenhuma conta muda sem a revenda salvar.
 */
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { AppError } from "../../shared/errors.js";
import { decryptSecret, encryptSecret } from "../../shared/crypto.js";
import { cleanHandle, validHandle } from "../whatsapp/infinitepay.client.js";
import { HANDLE_RE } from "../distribution/gateways/infinitepay.js";
import { ensureBot } from "../whatsapp/bot.service.js";
import { renewOverview, renewSettings, saveRenewSettings } from "../whatsapp/renew.service.js";
import { runtimePixConfig } from "../pix/providers/index.js";
import * as network from "./network.service.js";

const botRow = async (partnerId) => (await sequelize.query(
  `SELECT id, settings, mp_token_enc AS "tokenEnc", ip_key_enc AS "ipKeyEnc" FROM whatsapp_bots WHERE partner_id = :partnerId`,
  { replacements: { partnerId }, type: QueryTypes.SELECT }))[0] || null;
const open = (enc) => { try { return enc ? decryptSecret(enc) : null; } catch { return null; } };

/** Conta que recebe dos clientes: { method, tokenEnc | handle } ou null quando não há nenhuma pronta. */
function clientAccount(bot) {
  if (!bot) return null;
  const rs = renewSettings(bot);
  if (rs.provider === "infinitepay") return validHandle(rs.ipHandle) ? { method: "infinitepay", handle: cleanHandle(rs.ipHandle), ipKeyEnc: bot.ipKeyEnc } : null;
  return bot.tokenEnc ? { method: "mercadopago", tokenEnc: bot.tokenEnc } : null;
}

function sameAccount(account, row) {
  if (!account || !row || row.payment_method !== account.method) return false;
  if (account.method === "infinitepay") return cleanHandle(row.ip_handle) === account.handle;
  const token = open(account.tokenEnc);
  return Boolean(token) && token === open(row.mp_token_enc);
}

/** Recebimento de quem é dono da rede, no formato de revenda_pro_networks. O Pix da plataforma entra como a conta Mercado Pago dele. */
async function ownerRow(owner) {
  const networkId = network.networkIdOf(owner), row = await network.paymentRow(networkId);
  if (networkId !== network.DELTATV_NETWORK || (row?.payment_method ?? "platform") !== "platform") return row;
  const pix = await runtimePixConfig().catch(() => null);
  return pix?.provider === "mercadopago" && pix.accessToken ? { payment_method: "mercadopago", mp_token_enc: encryptSecret(pix.accessToken) } : null;
}
const copyable = (row) => Boolean((row?.payment_method === "mercadopago" && row.mp_token_enc) || (row?.payment_method === "infinitepay" && row.ip_handle));

export async function receiving(partnerId, { master, house = null }) {
  if (house) {
    const bot = await botRow(partnerId), row = await ownerRow(house.owner), account = clientAccount(bot);
    const [{ settings, hasMpToken, hasIpKey, month }, payment] = await Promise.all([renewOverview(partnerId, bot), network.paymentSettings(network.networkIdOf(house.owner))]);
    return { provider: settings.provider, ipHandle: settings.ipHandle, hasMpToken, hasIpKey, ready: Boolean(account), month: { paid: month.paid, cents: month.cents },
      network: { house: true, name: (await network.networkOwner(network.networkIdOf(house.owner)))?.name ?? "DeltaTV", method: payment.method, ready: payment.ready, same: sameAccount(account, row), copyable: copyable(row) } };
  }
  const bot = await botRow(partnerId);
  const [{ settings, hasMpToken, hasIpKey, month }, row] = await Promise.all([renewOverview(partnerId, bot), master ? network.paymentRow(partnerId) : null]);
  const account = clientAccount(bot);
  return {
    provider: settings.provider, ipHandle: settings.ipHandle, hasMpToken, hasIpKey, ready: Boolean(account),
    month: { paid: month.paid, cents: month.cents },
    network: master ? { ...(await network.paymentSettings(partnerId)), same: sameAccount(account, row) } : null,
  };
}

/** Salva a conta principal; com `shared`, a rede da Master passa a pagar nela também. */
export async function saveReceiving(partnerId, input, actor, { master, house = null }) {
  if ((input.shared || input.fromNetwork) && !master) throw new AppError(403, "MASTER_REQUIRED", "Somente Revenda Master tem rede.");
  if (house && input.shared) throw new AppError(422, "HOUSE_ACCOUNT", "Quem está abaixo desta conta já paga pelo recebimento da rede.");
  const { shared = false, fromNetwork = false, ...rest } = input;
  const data = fromNetwork ? networkInput(house ? await ownerRow(house.owner) : await network.paymentRow(partnerId)) : rest;
  if (!data.provider) throw new AppError(422, "VALIDATION_ERROR", "Escolha onde o pagamento cai.");
  const current = await botRow(partnerId);

  if (data.provider === "mercadopago") {
    delete data.ipHandle; delete data.ipKey;
    if (!data.mpToken) { delete data.mpToken; if (!current?.tokenEnc) throw new AppError(422, "TOKEN_REQUIRED", "Informe o Access Token do Mercado Pago."); }
  } else {
    delete data.mpToken;
    data.ipHandle = cleanHandle(data.ipHandle);
    if (!validHandle(data.ipHandle) || (shared && !HANDLE_RE.test(data.ipHandle)))
      throw new AppError(422, "INFINITEPAY_HANDLE_INVALID", "InfiniteTag inválida: use o seu nome de usuário do app InfinitePay, sem o $.");
    // A API Key pertence à conta da InfiniteTag: trocando a conta, a chave antiga não serve.
    if (data.ipKey === undefined && cleanHandle(renewSettings(current).ipHandle) !== data.ipHandle) data.ipKey = "";
  }
  const bot = await ensureBot(partnerId);
  const { account } = await saveRenewSettings(partnerId, bot.id, data, actor);
  if (shared) await network.useAccount(partnerId, clientAccount(await botRow(partnerId)), actor);
  return { ...(await receiving(partnerId, { master, house })), account };
}

/** Conta que já recebe da rede, para usar também com os clientes. */
function networkInput(row) {
  if (row?.payment_method === "mercadopago" && open(row.mp_token_enc)) return { provider: "mercadopago", mpToken: open(row.mp_token_enc) };
  if (row?.payment_method === "infinitepay" && row.ip_handle) {
    const key = open(row.ip_key_enc);
    return { provider: "infinitepay", ipHandle: row.ip_handle, ipKey: /^inchk_/.test(key || "") ? key : "" };
  }
  throw new AppError(422, "NO_NETWORK_ACCOUNT", "A sua rede ainda não paga por Mercado Pago nem InfinitePay.");
}

/** Desconecta a conta principal (e a rede, se ela paga na mesma). Nenhuma outra conta guardada entra no lugar. */
export async function disconnectReceiving(partnerId, actor, { master, house = null }) {
  const bot = await botRow(partnerId);
  const same = master && !house && sameAccount(clientAccount(bot), await network.paymentRow(partnerId));
  if (bot) await saveRenewSettings(partnerId, bot.id, { provider: "mercadopago", mpToken: "", ipHandle: "", ipKey: "" }, actor);
  if (same) await network.dropAccount(partnerId, actor);
  return receiving(partnerId, { master, house });
}
