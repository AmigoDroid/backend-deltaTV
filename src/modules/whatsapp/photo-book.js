/**
 * Fila e memória das fotos de perfil do WhatsApp (sem banco e sem arquivo: só o link, na memória do processo).
 *  - um número por vez, com intervalo, para não chamar atenção do WhatsApp;
 *  - limite por dia para cada robô;
 *  - o link do WhatsApp vence: a memória respeita a validade que vem nele (`oe`, em hexadecimal).
 * Não conhece HTTP nem banco, para poder ser testado sozinho.
 */
const HOUR = 3_600_000;

/** Só aceita imagem do próprio WhatsApp, por HTTPS. */
export function safePhotoUrl(value) {
  try {
    const u = new URL(String(value || ""));
    return u.protocol === "https:" && !u.username && !u.password && /(^|\.)whatsapp\.net$/.test(u.hostname) ? u.href : null;
  } catch { return null; }
}

/** Até quando guardar o link: 12 h, ou menos se ele vencer antes (com 10 min de folga). */
export function keepUntil(url, now) {
  const oe = /[?&]oe=([0-9a-f]{8})(&|$)/i.exec(url)?.[1];
  const expires = oe ? Number.parseInt(oe, 16) * 1000 - 600_000 : Infinity;
  return Math.max(now + 60_000, Math.min(now + 12 * HOUR, expires));
}

export function createPhotoBook({ lookup, now = Date.now, wait = (ms) => new Promise((r) => setTimeout(r, ms).unref?.()), gapMs = 1500, jitterMs = 1500, perDay = 300, maxEntries = 20_000 } = {}) {
  const known = new Map(); // "robô|número" -> { url, until }
  const bots = new Map(); // robô -> { queue, running, day, used, coldUntil }
  const keyOf = (bot, phone) => `${bot}|${phone}`;
  const today = () => new Date(now()).toISOString().slice(0, 10);
  const stateOf = (bot) => {
    let b = bots.get(bot);
    if (!b) bots.set(bot, (b = { queue: new Set(), running: false, day: today(), used: 0, coldUntil: 0 }));
    if (b.day !== today()) { b.day = today(); b.used = 0; }
    return b;
  };
  const read = (key) => {
    const hit = known.get(key);
    if (hit && hit.until > now()) return hit;
    known.delete(key);
    return null;
  };
  const remember = (key, url, until) => {
    known.delete(key); known.set(key, { url, until });
    while (known.size > maxEntries) known.delete(known.keys().next().value);
  };

  async function run(bot, b) {
    if (b.running) return;
    b.running = true;
    try {
      while (b.queue.size) {
        stateOf(bot);
        if (b.used >= perDay || b.coldUntil > now()) { b.queue.clear(); break; }
        const phone = b.queue.values().next().value;
        b.used += 1;
        try {
          const url = safePhotoUrl(await lookup(bot, phone));
          // Desligado no meio da consulta: a fila foi esvaziada e a resposta não é guardada.
          if (b.queue.delete(phone)) remember(keyOf(bot, phone), url, url ? keepUntil(url, now()) : now() + 24 * HOUR);
        } catch (e) {
          // Só este número é que não serve: segue para o próximo.
          if (e?.httpStatus === 400) { b.queue.delete(phone); remember(keyOf(bot, phone), null, now() + 24 * HOUR); if (b.queue.size) await wait(gapMs); continue; }
          // Robô fora do ar ou WhatsApp recusando: para por 10 min em vez de insistir.
          b.coldUntil = now() + 600_000; b.queue.clear(); break;
        }
        if (b.queue.size) await wait(gapMs + Math.random() * jitterMs);
      }
    } finally { b.running = false; }
  }

  return {
    /** Devolve na hora o que já se sabe e põe o resto na fila. `pending`: quantas ainda vêm. */
    ask(bot, phones) {
      const b = stateOf(bot); const photos = new Map();
      const closed = b.used >= perDay || b.coldUntil > now();
      for (const phone of new Set(phones)) {
        const hit = read(keyOf(bot, phone));
        if (hit) photos.set(phone, hit.url);
        else if (!closed) b.queue.add(phone);
      }
      if (b.queue.size) void run(bot, b);
      return { photos, pending: [...new Set(phones)].filter((p) => b.queue.has(p)).length };
    },
    /** Desligou as fotos ou desconectou: esquece tudo deste robô. */
    forget(bot) {
      const b = bots.get(bot);
      b?.queue.clear();
      for (const key of known.keys()) if (key.startsWith(`${bot}|`)) known.delete(key);
    },
  };
}
