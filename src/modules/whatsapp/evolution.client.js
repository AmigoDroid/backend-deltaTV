/*
 * Cliente da Evolution API (WhatsApp por QR code), rodando na própria VPS (deploy/evolution).
 * Configuração no .env do backend:
 *   EVOLUTION_API_URL=http://127.0.0.1:8080      (endereço interno da Evolution API)
 *   EVOLUTION_API_KEY=<a mesma AUTHENTICATION_API_KEY da Evolution>
 *   WHATSAPP_WEBHOOK_BASE=https://api.deltatv.com.br   (opcional; padrão PUBLIC_BASE_URL) — por onde a Evolution avisa as mensagens
 */
import { env } from "../../config/env.js";
import { AppError } from "../../shared/errors.js";

const base = () => (process.env.EVOLUTION_API_URL || "").replace(/\/+$/, "");
const key = () => process.env.EVOLUTION_API_KEY || "";
export const evolutionConfigured = () => !!(base() && key());
export const webhookBase = () => (process.env.WHATSAPP_WEBHOOK_BASE || env.publicBaseUrl).replace(/\/+$/, "");

async function call(method, path, body, { timeoutMs = 15000, allow404 = false } = {}) {
  if (!evolutionConfigured()) throw new AppError(503, "WHATSAPP_NOT_CONFIGURED", "O WhatsApp ainda não foi ativado neste servidor.");
  let res;
  try {
    res = await fetch(`${base()}${path}`, {
      method, headers: { apikey: key(), "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new AppError(503, "WHATSAPP_UNREACHABLE", "O serviço de WhatsApp não respondeu. Tente de novo em instantes.");
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 300) }; }
  if (res.status === 404 && allow404) return null;
  // Ao conectar ou reiniciar, a Evolution devolve o erro dentro de uma resposta 200.
  if (res.ok && data?.error === true) throw new AppError(502, "WHATSAPP_ERROR", `WhatsApp: ${String(data.message || "o serviço recusou o pedido").slice(0, 200)}`);
  if (!res.ok) {
    const msg = data?.response?.message || data?.message || data?.error || `erro ${res.status}`;
    const err = new AppError(502, "WHATSAPP_ERROR", `WhatsApp: ${Array.isArray(msg) ? msg.join(", ") : String(msg).slice(0, 200)}`);
    err.httpStatus = res.status;
    throw err;
  }
  return data;
}

const enc = encodeURIComponent;

export async function createInstance(name) {
  return call("POST", "/instance/create", { instanceName: name, qrcode: true, integration: "WHATSAPP-BAILEYS",
    groupsIgnore: true, rejectCall: false, alwaysOnline: false, readMessages: false, readStatus: false, syncFullHistory: false });
}

/** Webhook da instância. Tenta o formato aninhado (v2.x) e, se recusado, o formato plano. */
export async function setWebhook(name, url) {
  const events = ["MESSAGES_UPSERT", "CONNECTION_UPDATE", "CONTACTS_UPDATE", "CONTACTS_UPSERT"];
  try {
    return await call("POST", `/webhook/set/${enc(name)}`, { webhook: { enabled: true, url, byEvents: false, base64: false, events } });
  } catch (e) {
    if (e.httpStatus !== 400) throw e;
    return call("POST", `/webhook/set/${enc(name)}`, { enabled: true, url, webhookByEvents: false, webhookBase64: false, events });
  }
}

/**
 * A conexão com o WhatsApp está viva de verdade? Pede ao WhatsApp o perfil comercial do próprio número: essa consulta passa
 * sempre pela conexão (a /chat/whatsappNumbers não serve: a Evolution guarda a resposta por 7 dias e responde sem consultar).
 * Ter ou não perfil comercial não importa. Só conta como morta a falta de resposta ou o erro de conexão fechada.
 */
export async function socketAlive(name, phone) {
  if (!phone) return true; // sem o número não dá para testar: considera vivo
  try { await call("POST", `/chat/fetchBusinessProfile/${enc(name)}`, { number: String(phone) }, { timeoutMs: 20000 }); return true; }
  catch (e) { return e.httpStatus ? !/connection (closed|lost|terminated)|timed? ?out|not open|undefined/i.test(e.message) : false; }
}

/** Versão da Evolution API (ex.: "2.3.8"), ou null. */
export const version = () => call("GET", "/").then((r) => (/^\d+\.\d+/.test(r?.version || "") ? r.version : null), () => null);
/** Antes da 2.3.8 o número fica "conectado", mas para de receber mensagens até ler o QR de novo (Baileys #2858). */
export const goesDeaf = (v) => { const [a, b, c] = String(v || "").split(/[.-]/).map(Number); return !!v && (a < 2 || (a === 2 && (b < 3 || (b === 3 && (c || 0) < 8)))); };

/** Reinicia só esta instância (a sessão salva é reaproveitada: não precisa ler o QR de novo). */
export async function restartInstance(name) {
  try { return await call("POST", `/instance/restart/${enc(name)}`, {}, { timeoutMs: 30000 }); }
  catch (e) {
    if (e.httpStatus !== 404 && e.httpStatus !== 405) throw e;
    return call("PUT", `/instance/restart/${enc(name)}`, {}, { timeoutMs: 30000 });
  }
}

/** Para onde a instância está mandando os eventos (diagnóstico). */
export async function findWebhook(name) {
  const r = await call("GET", `/webhook/find/${enc(name)}`, null, { allow404: true }).catch(() => null);
  const w = r?.webhook || r;
  return w ? { url: w.url || null, enabled: w.enabled !== false, events: w.events || [] } : null;
}

/** QR code atual ({ base64: "data:image/png;base64,…", pairingCode, code }). */
export const connect = (name) => call("GET", `/instance/connect/${enc(name)}`);
export async function connectionState(name) {
  const r = await call("GET", `/instance/connectionState/${enc(name)}`, null, { allow404: true });
  return r?.instance?.state || r?.state || (r ? "close" : "missing");
}
export const logout = (name) => call("DELETE", `/instance/logout/${enc(name)}`, null, { allow404: true }).catch(() => null);
export const removeInstance = (name) => call("DELETE", `/instance/delete/${enc(name)}`, null, { allow404: true }).catch(() => null);
export async function fetchInstance(name) {
  const r = await call("GET", `/instance/fetchInstances?instanceName=${enc(name)}`, null, { allow404: true }).catch(() => null);
  const i = Array.isArray(r) ? r[0] : r;
  return i ? { phone: (i.ownerJid || i.owner || "").split("@")[0] || null, profileName: i.profileName || null, savedState: i.connectionStatus || null } : null;
}
export const sendText = (name, number, text) => call("POST", `/message/sendText/${enc(name)}`, { number, text, delay: 800 });
/** Link da foto de perfil de um número, ou null (sem foto, escondida ou número sem WhatsApp). Nada é baixado aqui. */
export const profilePicture = (name, number) => call("POST", `/chat/fetchProfilePictureUrl/${enc(name)}`, { number: String(number) }).then((r) => r?.profilePictureUrl || null);
