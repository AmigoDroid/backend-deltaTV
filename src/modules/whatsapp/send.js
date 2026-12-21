/*
 * Envio de mensagens do bot. Guarda os ids das mensagens que o BOT mandou: o eco "fromMe" delas
 * não pode ser confundido com a revenda respondendo pelo celular (o que pausaria a conversa).
 */
import * as evo from "./evolution.client.js";

const sentIds = new Map();
export function rememberSent(id) {
  if (!id) return;
  sentIds.set(id, Date.now());
  if (sentIds.size > 5000) for (const k of [...sentIds.keys()].slice(0, 1000)) sentIds.delete(k);
}
export const wasSentByBot = (id) => sentIds.has(id);

export async function say(bot, jid, text) {
  const r = await evo.sendText(bot.instanceName, jid, text).catch((e) => { console.warn(`[whatsapp] envio falhou (${bot.instanceName}):`, e.message); return null; });
  rememberSent(r?.key?.id);
  return r;
}

/** Telefone em dígitos -> jid do WhatsApp (acrescenta o 55 quando vier só DDD + número). */
export function jidOf(phone) {
  let d = String(phone || "").replace(/\D/g, "");
  if (d.length === 10 || d.length === 11) d = `55${d}`;
  return d.length >= 12 && d.length <= 15 ? `${d}@s.whatsapp.net` : null;
}

export const formatPhone = (p) => {
  const d = String(p || "").replace(/\D/g, "");
  if (d.length === 13 && d.startsWith("55")) return `(${d.slice(2, 4)}) ${d.slice(4, 9)}-${d.slice(9)}`;
  if (d.length === 12 && d.startsWith("55")) return `(${d.slice(2, 4)}) ${d.slice(4, 8)}-${d.slice(8)}`;
  return d ? `+${d}` : "sem número";
};
