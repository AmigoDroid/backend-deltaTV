/**
 * Fotos de perfil dos clientes no Revenda Pro (novidade `fotos-whatsapp`).
 * A revenda liga em WhatsApp > Fotos dos clientes (nasce desligado). O robô dela pergunta ao WhatsApp o link da foto; a imagem vai do
 * WhatsApp direto para o navegador. Aqui não se grava foto nem link: o link fica só na memória, por até 12 h (photo-book.js).
 * O painel manda os ids das fichas, nunca o número: só dá para consultar clientes da própria conta.
 */
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import * as evo from "./evolution.client.js";
import { addressesOf, createPhotoBook } from "./photo-book.js";
import { jidOf } from "./send.js";

const q = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const book = createPhotoBook({ lookup: evo.profilePicture, forms: addressesOf });
const numberOf = (phone) => jidOf(phone)?.split("@")[0] || null;

/** { enabled, connected, photos: { [clientId]: url | null }, pending } */
export async function clientPhotos(partnerId, clientIds) {
  const [bot] = await q(`SELECT instance_name AS "instanceName", status, settings FROM whatsapp_bots WHERE partner_id = :partnerId`, { partnerId });
  if (!bot?.settings?.photos || !evo.evolutionConfigured()) return { enabled: false, connected: bot?.status === "connected", photos: {}, pending: 0 };
  if (bot.status !== "connected") return { enabled: true, connected: false, photos: {}, pending: 0 };
  const rows = await q(`SELECT id, phone FROM reseller_clients WHERE partner_id = :partnerId AND id IN (:clientIds) AND phone IS NOT NULL`, { partnerId, clientIds });
  const wanted = rows.map((r) => ({ id: r.id, number: numberOf(r.phone) })).filter((r) => r.number);
  const { photos, pending } = book.ask(bot.instanceName, wanted.map((r) => r.number));
  return { enabled: true, connected: true, pending, photos: Object.fromEntries(wanted.filter((r) => photos.has(r.number)).map((r) => [r.id, photos.get(r.number)])) };
}

/** Só números, para a revenda saber se está funcionando. */
export const photoStats = (instanceName) => book.stats(instanceName);
export const forgetPhotos = (instanceName) => book.forget(instanceName);
