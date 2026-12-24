/*
 * Ajustes da lista de UMA TV pelo Revenda Pro (tela Clientes e TVs):
 *  - trocar usuário e senha do painel IPTV: testa no servidor da TV, grava (cifrado) e a TV recarrega o acesso na hora;
 *  - migrar a TV para outro DNS da revenda: testa a conta no destino, move só esta TV e, se o código dela não permite
 *    o destino, passa a TV para um código da revenda que permite.
 * Só ativações da própria revenda, ativas e com conta Xtream do painel (lista por link não tem usuário/senha aqui).
 * A TV recebe o aviso "dns-changed" (dirigido a ela) e busca o acesso novo, sem mexer nas outras TVs.
 */
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { PartnerCode, PartnerProvider } from "../../db/models/index.js";
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { decryptSecret, encryptSecret } from "../../shared/crypto.js";
import { probeCredentials } from "../providers/provider.service.js";
import { serversForCode, invalidateServerPools, setCodeServers } from "../provider-monitor/code-pool.service.js";
import { clearResolutionCache } from "../provider-monitor/resolve.service.js";
import { clearXtreamCache } from "../xtream/xtream.client.js";
import { migrateTvs } from "./dns-migrate.service.js";
import * as partners from "../partners/partner.service.js";

const q = (sql, replacements, transaction) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });

async function activationOf(partnerId, activationId) {
  const [a] = await q(`SELECT a.id, a.device_id AS "deviceId", trim(a.mac) AS mac, a.provider_id AS "providerId", a.partner_code_id AS "codeId",
      a.credentials_enc AS cred, a.playlist_url_enc AS "playlistUrl", a.status
    FROM activations a WHERE a.id = :activationId AND a.partner_id = :partnerId`, { activationId, partnerId });
  if (!a) throw new AppError(404, "NOT_FOUND", "TV não encontrada nesta conta.");
  if (a.status !== "active") throw new AppError(409, "TV_NOT_ACTIVE", "A lista desta TV não está ativa (bloqueada ou removida).");
  if (a.playlistUrl) throw new AppError(422, "LIST_BY_URL", "Esta TV usa uma lista por link: troque o link em “Enviar lista”, não há usuário e senha aqui.");
  if (!a.providerId || !a.cred) throw new AppError(422, "NO_PANEL_ACCOUNT", "Esta TV não tem conta do painel IPTV para editar.");
  return a;
}

async function notifyTv(a) {
  clearResolutionCache();
  try { clearXtreamCache(); } catch { /* cache só em memória */ }
  try {
    const { broadcastDeviceHint } = await import("../../realtime/device-channel.js");
    broadcastDeviceHint({ topic: "dns-changed", activationId: a.id, deviceId: a.deviceId });
  } catch (e) { console.warn("[tv-access] aviso à TV:", e.message); }
}

/** Usuário atual (para preencher o formulário). A senha nunca sai do servidor. */
export async function accessInfo(partnerId, activationId) {
  const a = await activationOf(partnerId, activationId);
  let username = "";
  try { username = JSON.parse(decryptSecret(a.cred)).username || ""; } catch { username = ""; }
  const providers = await PartnerProvider.findAll({ where: { partnerId, deletedAt: null }, attributes: ["id", "name", "baseUrl", "status"], order: [["name", "ASC"]], raw: true });
  const health = providers.length ? await q(`SELECT provider_id AS id, state, latency_ms AS "latencyMs" FROM provider_health WHERE provider_id IN (:ids)`, { ids: providers.map((p) => p.id) }) : [];
  const hOf = new Map(health.map((h) => [h.id, h]));
  return {
    activationId: a.id, mac: a.mac, username, providerId: a.providerId,
    providers: providers.map((p) => ({ id: p.id, name: p.name, active: p.status === "active", current: p.id === a.providerId, state: hOf.get(p.id)?.state || "unknown", latencyMs: hOf.get(p.id)?.latencyMs ?? null })),
  };
}

/** Troca usuário e senha da lista desta TV. Senha em branco = mantém a atual. */
export async function changeCredentials(partnerId, activationId, { username, password, force = false }, actor) {
  const a = await activationOf(partnerId, activationId);
  let current;
  try { current = JSON.parse(decryptSecret(a.cred)); } catch { current = {}; }
  const user = String(username || "").trim();
  const pass = password ? String(password) : String(current.password || "");
  if (!user || !pass) throw new AppError(422, "VALIDATION_ERROR", "Informe o usuário e a senha.");
  if (user === current.username && pass === current.password) return { changed: false, message: "Usuário e senha iguais aos atuais." };
  const provider = await PartnerProvider.findByPk(a.providerId);
  const probe = await probeCredentials(provider, { username: user, password: pass }).catch(() => ({ ok: false, reason: "unreachable" }));
  if (!probe.ok && probe.reason === "invalid" && !force) {
    throw new AppError(422, "CREDENTIALS_REJECTED", `O servidor “${provider.name}” recusou este usuário e senha. Confira no painel IPTV.`, { canForce: true });
  }
  await sequelize.query("UPDATE activations SET credentials_enc = :enc, updated_at = now() WHERE id = :id",
    { replacements: { enc: encryptSecret(JSON.stringify({ username: user, password: pass })), id: a.id } });
  await audit({ actor, action: "revenda.tv.credentials_change", entityType: "activation", entityId: a.id,
    metadata: { partnerId, mac: a.mac, from: current.username || null, to: user, verified: !!probe.ok, forced: !!force && !probe.ok } }).catch(() => null);
  await notifyTv(a);
  return { changed: true, verified: !!probe.ok,
    message: probe.ok ? "Usuário e senha trocados. A TV já está usando o acesso novo."
      : "Salvo. O servidor não respondeu ao teste agora; a TV vai usar o acesso novo assim que conectar." };
}

/** Troca o usuário antigo pelo novo em todas as TVs deste DNS que o usavam (as bloqueadas também). Devolve quantas mudaram. */
export async function replaceAccess(partnerId, providerId, oldUsername, { username, password }) {
  const rows = await q(`SELECT id, device_id AS "deviceId", status, credentials_enc AS enc FROM activations
      WHERE partner_id = :partnerId AND provider_id = :providerId AND status <> 'revoked' AND credentials_enc IS NOT NULL`, { partnerId, providerId });
  const mine = rows.filter((a) => { try { return JSON.parse(decryptSecret(a.enc)).username === oldUsername; } catch { return false; } });
  for (const a of mine) {
    await sequelize.query("UPDATE activations SET credentials_enc = :enc, updated_at = now() WHERE id = :id", { replacements: { enc: encryptSecret(JSON.stringify({ username, password })), id: a.id } });
    if (a.status === "active") await notifyTv(a);
  }
  return mine.length;
}

/** Move esta TV para outro DNS da revenda (troca o código da TV se o atual não permitir o destino). */
export async function migrateOne(partnerId, activationId, { toId, force = false, addToCode = false }, actor) {
  const a = await activationOf(partnerId, activationId);
  if (a.providerId === toId) throw new AppError(422, "SAME_DNS", "A TV já está neste DNS.");
  let codeSwitched = null;
  if (a.codeId) {
    const code = await PartnerCode.findOne({ where: { id: a.codeId, partnerId }, raw: true });
    const servers = code ? await serversForCode(code, { bypassCache: true }).catch(() => []) : [];
    if (!servers.some((s) => s.id === toId)) {
      // procura um código da revenda que use o destino (principal ou no conjunto)
      const [alt] = await q(`SELECT c.id, c.code FROM partner_codes c WHERE c.partner_id = :partnerId AND c.deleted_at IS NULL AND c.status = 'active'
          AND (c.provider_id = :toId OR EXISTS (SELECT 1 FROM code_server_pools sp WHERE sp.code_id = c.id AND sp.provider_id = :toId))
        ORDER BY (c.provider_id = :toId) DESC, c.created_at LIMIT 1`, { partnerId, toId });
      if (alt) codeSwitched = alt;
      else if (addToCode && code) {
        // a revenda autorizou: o DNS de destino entra no conjunto do código desta TV (respeita o limite do plano)
        const links = await q("SELECT provider_id AS id FROM code_server_pools WHERE code_id = :id", { id: code.id });
        const ids = [...new Set([...(links.length ? links.map((l) => l.id) : [code.providerId].filter(Boolean)), toId])];
        try { await setCodeServers(partnerId, code.id, ids, actor); invalidateServerPools(code.id); }
        catch (e) {
          if (!/^PLAN_/.test(e.code || "")) throw e;
          // o plano não deixa um código ter dois DNS: cria um código só para o destino e passa esta TV para ele
          const dest = await PartnerProvider.findOne({ where: { id: toId, partnerId }, attributes: ["name"], raw: true });
          const made = await partners.createCode(partnerId, { label: `DNS ${dest?.name || ""}`.trim().slice(0, 120), providerId: toId }, actor, { oneServerPerCode: true });
          codeSwitched = { id: made.id, code: made.code };
        }
      } else {
        const dest = await PartnerProvider.findOne({ where: { id: toId, partnerId }, attributes: ["name"], raw: true });
        throw new AppError(409, "CODE_BLOCKS_DNS", `O código ${code?.code || "desta TV"} não usa o DNS “${dest?.name || "de destino"}”, e nenhum outro código seu usa.`,
          { canAddToCode: !!code, code: code?.code || null, dns: dest?.name || null });
      }
    }
  }
  if (codeSwitched) await sequelize.query("UPDATE activations SET partner_code_id = :code, updated_at = now() WHERE id = :id", { replacements: { code: codeSwitched.id, id: a.id } });
  try {
    const r = await migrateTvs(partnerId, a.providerId, { toId, activationIds: [a.id], force, notify: false }, actor);
    if (!r.moved) throw new AppError(409, "NOT_MOVED", "Não foi possível mover esta TV agora. Tente de novo.");
    invalidateServerPools();
    await notifyTv(a);
    return { moved: true, from: r.from, to: r.to, codeSwitched: codeSwitched?.code || null, credentials: r.credentials,
      message: `TV migrada de “${r.from}” para “${r.to}”${codeSwitched ? ` (agora no código ${codeSwitched.code})` : ""}. Ela já está buscando o servidor novo.` };
  } catch (e) {
    // não migrou: o código volta a ser o de antes
    if (codeSwitched) await sequelize.query("UPDATE activations SET partner_code_id = :code, updated_at = now() WHERE id = :id", { replacements: { code: a.codeId, id: a.id } }).catch(() => {});
    throw e;
  }
}
