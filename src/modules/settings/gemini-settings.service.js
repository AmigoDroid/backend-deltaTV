/**
 * Chave e preferências do Gemini (IA que escreve o texto da narração), gerenciadas no painel admin em Configurações Globais > IA (Gemini).
 * A chave fica cifrada em uma linha própria de platform_settings e nenhuma resposta a devolve. GEMINI_API_KEY do .env é a reserva.
 */
import { PlatformSetting } from "../../db/models/index.js";
import { audit } from "../../shared/audit.js";
import { decryptSecret, encryptSecret } from "../../shared/crypto.js";
import { AppError } from "../../shared/errors.js";

const KEY = "gemini"; const TTL_MS = 30_000; const API = "https://generativelanguage.googleapis.com/v1beta/";
/** Usado quando a lista de modelos do Google não responde. */
const RESERVA = "gemini-3.5-flash-lite"; const PADRAO = { enabled: true, model: "auto", dailyLimit: 300 };
let cached = null, until = 0, generation = 0, lista = { at: 0, key: "", models: [] };

export const clearGeminiCache = () => { generation += 1; cached = null; until = 0; lista = { at: 0, key: "", models: [] }; };

async function load() {
  if (cached && Date.now() < until) return cached;
  const current = generation; const v = (await PlatformSetting.findByPk(KEY))?.value || {}; let key = "", source = "none", unreadable = false;
  if (v.key) { try { key = decryptSecret(v.key); source = "panel"; } catch { unreadable = true; } } // ENCRYPTION_KEY trocada: é preciso salvar de novo
  if (!key && process.env.GEMINI_API_KEY) { key = process.env.GEMINI_API_KEY.trim(); source = "env"; }
  const value = { key, source, unreadable, updatedAt: v.updatedAt || null, enabled: v.enabled ?? PADRAO.enabled, model: v.model || PADRAO.model, dailyLimit: v.dailyLimit ?? PADRAO.dailyLimit };
  if (current === generation) { cached = value; until = Date.now() + TTL_MS; } return value;
}
/** Para uso interno do servidor. */
export const getGemini = load;
/** Nunca devolve a chave: só a origem e os 4 últimos caracteres. */
export async function getGeminiStatus() { const { key, ...s } = await load(); return { ...s, configured: !!key, hint: key ? `••••${key.slice(-4)}` : null }; }

export function geminiRequest(path, key, { method = "GET", body, timeout = 10_000 } = {}) {
  return fetch(API + path, { method, headers: { "x-goog-api-key": key, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) }, body: body && JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(timeout) });
}
/** Mensagem clara para cada recusa do Google. */
export function geminiProblem(status, body) {
  const motivo = JSON.stringify(body?.error || "").slice(0, 2000);
  if (status === 401 || status === 403 || /API_KEY_INVALID|API key not valid|API key expired/i.test(motivo)) return new AppError(422, "GEMINI_KEY_REJECTED", "O Google recusou esta chave. Confira se copiou a chave completa e se ela está ativa no Google AI Studio.");
  if (status === 429) return new AppError(429, "GEMINI_QUOTA", "A cota gratuita do Gemini acabou por agora. Ela volta sozinha, no máximo no dia seguinte.");
  if (status === 404) return new AppError(422, "GEMINI_MODEL_GONE", "O modelo escolhido não existe mais no Google. Escolha outro ou deixe no automático.");
  if (status === 400 && /location is not supported/i.test(motivo)) return new AppError(422, "GEMINI_REGION", "O Google não libera o Gemini gratuito no país deste servidor.");
  return new AppError(502, "GEMINI_UNAVAILABLE", `O Gemini não respondeu agora (HTTP ${status}). Tente de novo em instantes.`);
}
const versao = (id) => Number(/^gemini-(\d+(?:\.\d+)?)-/.exec(id)?.[1]) || 0; const leve = (id) => /^gemini-\d+(\.\d+)?-flash-lite$/.test(id);
/** Modelos de texto da família Flash, os que entram no plano gratuito. Os leves primeiro: têm a maior cota por dia. */
export async function listModels(key) {
  if (lista.key === key && Date.now() - lista.at < 12 * 3_600_000) return lista.models;
  let reply, body; try { reply = await geminiRequest("models?pageSize=200", key); body = await reply.json().catch(() => null); } catch { throw new AppError(502, "GEMINI_UNAVAILABLE", "Não foi possível falar com o Google. Tente novamente."); }
  if (!reply.ok) throw geminiProblem(reply.status, body);
  const models = (body?.models || []).filter((m) => (m.supportedGenerationMethods || []).includes("generateContent")).map((m) => String(m.name || "").replace(/^models\//, "")).filter((id) => /^gemini-\d+(\.\d+)?-flash(-lite)?$/.test(id)).sort((a, b) => leve(b) - leve(a) || versao(b) - versao(a));
  lista = { at: Date.now(), key, models }; return models;
}
/** "auto" = o modelo leve mais novo que a chave alcança. */
export async function chosenModel({ key, model }) { if (model !== "auto") return model; try { return (await listModels(key))[0] || RESERVA; } catch (e) { if (e.code === "GEMINI_KEY_REJECTED") throw e; return RESERVA; } }
export async function geminiModels() { const { key } = await load(); if (!key) throw new AppError(422, "GEMINI_NOT_CONFIGURED", "Nenhuma chave do Gemini configurada."); return { models: await listModels(key) }; }

export async function saveGemini({ key, enabled, model, dailyLimit }, actor) {
  const nova = key || (await load()).key; if (key) { clearGeminiCache(); await listModels(key); } // só grava chave que o Google aceitou
  if (model !== "auto" && nova && !(await listModels(nova)).includes(model)) throw new AppError(422, "GEMINI_MODEL_GONE", "Este modelo não está disponível para a sua chave.");
  await PlatformSetting.sequelize.transaction(async (transaction) => {
    const antes = (await PlatformSetting.findByPk(KEY, { transaction, lock: transaction.LOCK.UPDATE }))?.value || {};
    await PlatformSetting.upsert({ key: KEY, value: { ...(antes.key ? { key: antes.key } : {}), ...(key ? { key: encryptSecret(key) } : {}), enabled, model, dailyLimit, updatedAt: new Date().toISOString() } }, { transaction });
    await audit({ actor, action: "platform.gemini.update", entityType: "platform_settings", entityId: KEY, metadata: { trocouChave: !!key, enabled, model, dailyLimit }, transaction });
  });
  clearGeminiCache(); return getGeminiStatus();
}
export async function removeGemini(actor) {
  await PlatformSetting.sequelize.transaction(async (transaction) => { await PlatformSetting.destroy({ where: { key: KEY }, transaction }); await audit({ actor, action: "platform.gemini.delete", entityType: "platform_settings", entityId: KEY, transaction }); });
  clearGeminiCache(); return getGeminiStatus();
}
