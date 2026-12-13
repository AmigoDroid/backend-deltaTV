/**
 * Chave TMDB gerenciada pelo painel. Fica cifrada (AES-256-GCM) em uma linha própria de platform_settings,
 * separada de "defaults" para nunca sair em GET /platform-settings. TMDB_READ_TOKEN do .env é a reserva.
 */
import { PlatformSetting } from "../../db/models/index.js";
import { audit } from "../../shared/audit.js";
import { encryptSecret, decryptSecret } from "../../shared/crypto.js";
import { AppError } from "../../shared/errors.js";

const KEY = "tmdb";
const TTL_MS = 30_000;
let cached = null, until = 0, generation = 0;

export const clearTmdbCache = () => { generation++; cached = null; until = 0; };

async function load() {
  if (cached && Date.now() < until) return cached;
  const current = generation;
  const row = await PlatformSetting.findByPk(KEY);
  let token = "", source = "none", unreadable = false, updatedAt = null;
  if (row?.value?.token) {
    try {
      token = decryptSecret(row.value.token);
      source = "panel";
      updatedAt = row.value.updatedAt || null;
    } catch {
      unreadable = true; // ENCRYPTION_KEY trocada: é preciso salvar a chave de novo
    }
  }
  if (!token && process.env.TMDB_READ_TOKEN) {
    token = process.env.TMDB_READ_TOKEN.trim();
    source = "env";
  }
  const value = { token, source, unreadable, updatedAt };
  if (current === generation) { cached = value; until = Date.now() + TTL_MS; }
  return value;
}

export const getTmdbToken = async () => (await load()).token;

/** Nunca devolve a chave: só a origem e os 4 últimos caracteres. */
export async function getTmdbStatus() {
  const { token, source, unreadable, updatedAt } = await load();
  return { configured: !!token, source, unreadable, updatedAt, hint: token ? `••••${token.slice(-4)}` : null };
}

/** Aceita o "API Read Access Token" (v4) ou a "API Key" (v3, 32 caracteres hexadecimais). */
export function tmdbRequest(url, token) {
  const destination = new URL(url);
  const headers = { Accept: "application/json" };
  if (/^[a-f0-9]{32}$/i.test(token)) destination.searchParams.set("api_key", token);
  else headers.Authorization = `Bearer ${token}`;
  return fetch(destination, { headers, redirect: "error", signal: AbortSignal.timeout(7000) });
}

export async function testTmdbToken(token) {
  let reply;
  try {
    reply = await tmdbRequest("https://api.themoviedb.org/3/configuration", token);
  } catch {
    throw new AppError(502, "TMDB_UNAVAILABLE", "Não foi possível falar com o TMDB. Tente novamente.");
  }
  if (reply.status === 401 || reply.status === 403)
    throw new AppError(422, "TMDB_TOKEN_REJECTED", "O TMDB recusou esta chave. Confira se copiou a chave completa.");
  if (!reply.ok) throw new AppError(502, "TMDB_UNAVAILABLE", `O TMDB respondeu HTTP ${reply.status}. Tente novamente.`);
}

export async function testCurrentTmdbToken() {
  const token = await getTmdbToken();
  if (!token) throw new AppError(422, "TMDB_NOT_CONFIGURED", "Nenhuma chave TMDB configurada.");
  await testTmdbToken(token);
  return { ok: true };
}

export async function saveTmdbToken(token, actor) {
  await testTmdbToken(token); // só grava chave que o TMDB aceitou
  await PlatformSetting.sequelize.transaction(async (transaction) => {
    await PlatformSetting.upsert({ key: KEY, value: { token: encryptSecret(token), updatedAt: new Date().toISOString() } }, { transaction });
    await audit({ actor, action: "platform.tmdb.update", entityType: "platform_settings", entityId: KEY, transaction });
  });
  clearTmdbCache();
  return getTmdbStatus();
}

export async function removeTmdbToken(actor) {
  await PlatformSetting.sequelize.transaction(async (transaction) => {
    await PlatformSetting.destroy({ where: { key: KEY }, transaction });
    await audit({ actor, action: "platform.tmdb.delete", entityType: "platform_settings", entityId: KEY, transaction });
  });
  clearTmdbCache();
  return getTmdbStatus();
}
