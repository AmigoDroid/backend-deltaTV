import { sequelize } from "../../db/sequelize.js";
import { env } from "../../config/env.js";

/**
 * Presença (online/offline) de dispositivos — mecanismo leve, sem tabela nova e sem conexão persistente.
 *
 * Como funciona
 *  - "Online" = o aparelho deu sinal de vida nos últimos PRESENCE_WINDOW_SECONDS (padrão 90 s).
 *  - Sinal de vida = qualquer requisição autenticada do aparelho (API do cliente, token de reprodução, rota espelho Xtream)
 *    OU o heartbeat explícito (POST /api/v1/client/heartbeat), que cobre o aparelho parado num menu ou assistindo a uma
 *    conexão longa sem novas requisições.
 *  - Cada sinal só escreve em um Map em memória (O(1), sem I/O). A cada PRESENCE_FLUSH_SECONDS (padrão 15 s) os ids "sujos"
 *    são gravados de uma vez em devices.last_seen_at (UM UPDATE em lote). Resultado: milhares de TVs = 1 query a cada 15 s.
 *  - Leitura: usa o maior entre a memória deste processo (mais fresca) e o valor do banco (vale para várias instâncias).
 *
 * Limites assumidos (por desenho): com várias instâncias da API, o banco enxerga o sinal com atraso de até PRESENCE_FLUSH_SECONDS;
 * por isso a janela deve ser maior que (intervalo do heartbeat + flush). Um reinício perde, no máximo, um ciclo de flush
 * (stopPresence() faz um flush final no desligamento normal).
 */

const MAX_TRACKED = 100_000;
const BATCH = 1000;

const seen = new Map(); // deviceId -> epoch ms do último sinal
const dirty = new Set(); // deviceIds ainda não gravados no banco
let timer = null;
let flushing = null;

const windowMs = () => env.presenceWindowSeconds * 1000;

/** Registra que o aparelho está vivo agora. Barato: só memória. */
export function forgetDevice(deviceId) { seen.delete(deviceId); dirty.delete(deviceId); }

/**
 * Canal em tempo real fechado (a TV desligou ou saiu do app): fica offline NA HORA, sem esperar a janela de 90 s.
 * Qualquer sinal de vida depois disso (touchDevice) volta a valer.
 */
const gone = new Map(); // deviceId -> epoch ms em que o canal fechou
export function markDisconnected(deviceId, now = Date.now()) {
  if (!deviceId) return;
  gone.set(deviceId, now);
  if (gone.size > MAX_TRACKED) for (const [k, t] of gone) if (now - t > windowMs()) gone.delete(k);
}

export function touchDevice(deviceId, now = Date.now()) {
  if (!deviceId) return;
  gone.delete(deviceId);
  seen.set(deviceId, now);
  dirty.add(deviceId);
  if (seen.size > MAX_TRACKED) prune(now); // teto de memória
}

const toMs = (v) => (v == null ? null : new Date(v).getTime());

/** Puro: o instante está dentro da janela? */
export function isOnline(lastSeen, { now = Date.now(), window = windowMs() } = {}) {
  const t = toMs(lastSeen);
  return t != null && Number.isFinite(t) && now - t <= window;
}

/** Combina o valor do banco com a memória deste processo. Devolve { online, lastSeenAt }. */
export function presenceOf(deviceId, dbLastSeen, opts = {}) {
  const mem = deviceId ? seen.get(deviceId) : undefined;
  const db = toMs(dbLastSeen);
  const best = Math.max(mem ?? -Infinity, db ?? -Infinity);
  if (!Number.isFinite(best)) return { online: false, lastSeenAt: null };
  const closed = deviceId ? gone.get(deviceId) : undefined;
  if (closed != null && closed >= best) return { online: false, lastSeenAt: new Date(best) };
  return { online: isOnline(best, opts), lastSeenAt: new Date(best) };
}

/** Condição SQL "online" para a coluna last_seen_at do alias informado. `window` vem do env (inteiro) — sem injeção. */
export function onlineSql(alias = "Device", online = true) {
  const col = `"${alias}"."last_seen_at"`;
  const cutoff = `now() - (${Math.trunc(env.presenceWindowSeconds)} * interval '1 second')`;
  return online ? `${col} >= ${cutoff}` : `(${col} IS NULL OR ${col} < ${cutoff})`;
}

/**
 * Quantos aparelhos estão online agora. Usa a MESMA regra das listas (presenceOf): maior entre o banco e a memória
 * deste processo. Antes só lia o banco e, enquanto o flush não gravava (ou se falhasse), o painel mostrava 0/atrasado
 * mesmo com a lista marcando os aparelhos como online.
 */
export async function countOnline() {
  const w = env.presenceWindowSeconds;
  const [rows] = await sequelize.query(
    `SELECT count(*)::int AS n FROM devices WHERE last_seen_at >= now() - (:w * interval '1 second')`,
    { replacements: { w } },
  );
  let total = rows[0]?.n ?? 0;

  // Sinais recentes ainda não gravados (ou cujo banco está mais velho): soma os que o banco ainda não conta como online.
  const cutoff = Date.now() - windowMs();
  // Só os "sujos": os já gravados o banco já conta, então a consulta extra fica pequena.
  const pending = [...dirty].filter((id) => (seen.get(id) ?? 0) >= cutoff);
  for (let i = 0; i < pending.length; i += BATCH) {
    const [extra] = await sequelize.query(
      `SELECT count(*)::int AS n FROM devices
        WHERE id IN (:ids) AND (last_seen_at IS NULL OR last_seen_at < now() - (:w * interval '1 second'))`,
      { replacements: { ids: pending.slice(i, i + BATCH), w } },
    );
    total += extra[0]?.n ?? 0;
  }
  return total;
}

/** Online agora entre os aparelhos com ativação ativa deste parceiro (isolamento: partnerId vem do token, nunca do cliente). */
export async function countOnlineForPartner(partnerId) {
  const [rows] = await sequelize.query(
    `SELECT count(DISTINCT d.id)::int AS n
       FROM devices d JOIN activations a ON a.device_id = d.id
      WHERE a.partner_id = :partnerId AND a.status = 'active'
        AND d.last_seen_at >= now() - (:w * interval '1 second')`,
    { replacements: { partnerId, w: env.presenceWindowSeconds } },
  );
  let count = rows[0]?.n ?? 0;
  const cutoff = Date.now() - windowMs();
  const pending = [...dirty].filter(id => (seen.get(id) ?? 0) >= cutoff);
  // Mesma fonte do contador global; não contar IDs já vistos no banco.
  for (let i = 0; i < pending.length; i += BATCH) {
    const [extra] = await sequelize.query(`
      SELECT count(DISTINCT d.id)::int AS n
      FROM devices d JOIN activations a ON a.device_id = d.id
      WHERE a.partner_id = :partnerId AND a.status = 'active'
        AND d.id IN (:ids)
        AND (d.last_seen_at IS NULL OR d.last_seen_at < now() - (:w * interval '1 second'))`,
      { replacements: { partnerId, ids: pending.slice(i, i + BATCH), w: env.presenceWindowSeconds } },
    );
    count += extra[0]?.n ?? 0;
  }
  return count;
}

function prune(now = Date.now()) {
  const limit = now - windowMs() * 2;
  for (const [id, t] of seen) if (t < limit && !dirty.has(id)) seen.delete(id);
  // Ainda acima do teto (rajada enorme): descarta os mais antigos já gravados.
  if (seen.size > MAX_TRACKED) for (const id of seen.keys()) { if (!dirty.has(id)) seen.delete(id); if (seen.size <= MAX_TRACKED) break; }
}

/** Grava os sinais pendentes. Nunca lança: em falha, devolve os ids à fila para a próxima rodada. */
export function flushPresence() {
  if (flushing) return flushing;
  flushing = Promise.resolve().then(async () => {
    const ids = [...dirty];
    if (!ids.length) { prune(); return 0; }
    dirty.clear();
    for (let i = 0; i < ids.length; i += BATCH) {
        const part = ids.slice(i, i + BATCH);
        const stamps = part.map((id) => new Date(seen.get(id) ?? Date.now()).toISOString());
        try {
          await sequelize.query(
            `UPDATE devices d SET last_seen_at = v.ts
               FROM unnest(ARRAY[:ids]::uuid[], ARRAY[:stamps]::timestamptz[]) AS v(id, ts)
              WHERE d.id = v.id AND (d.last_seen_at IS NULL OR d.last_seen_at < v.ts)`,
            { replacements: { ids: part, stamps } },
          );
        } catch (e) {
          part.forEach((id) => dirty.add(id));
          ids.slice(i + BATCH).forEach((id) => dirty.add(id));
          console.error("[presence] falha ao gravar:", e.message);
          return 0;
        }
      }
      prune();
      return ids.length;
  }).finally(() => { flushing = null; });
  return flushing;
}

export function startPresence() {
  if (timer) return;
  timer = setInterval(() => { flushPresence(); }, env.presenceFlushSeconds * 1000);
  timer.unref();
}

export async function stopPresence() {
  if (timer) clearInterval(timer);
  timer = null;
  await flushPresence();
}

// Somente testes.
export const _resetPresence = () => { seen.clear(); dirty.clear(); };
export const _dirtySize = () => dirty.size;
