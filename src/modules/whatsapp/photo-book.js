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

/**
 * Celular do Brasil pode estar no WhatsApp com ou sem o nono dígito, e a Evolution tira o 9 por conta própria (DDD 31 em diante).
 * Mandando o endereço completo ela não mexe: tenta primeiro a forma mais comum do DDD e depois a outra.
 */
export function addressesOf(phone) {
  const m = /^55(\d\d)(9?)([6-9]\d{7})$/.exec(phone);
  const list = m ? [`55${m[1]}${m[3]}`, `55${m[1]}9${m[3]}`] : [phone];
  if (m && Number(m[1]) < 31) list.reverse();
  return list.map((n) => `${n}@s.whatsapp.net`);
}

export function createPhotoBook({ lookup, now = Date.now, wait = (ms) => new Promise((r) => setTimeout(r, ms).unref?.()), gapMs = 1500, jitterMs = 1500, perDay = 300, maxFails = 4, maxEntries = 20_000, forms = (phone) => [phone] } = {}) {
  const known = new Map(); // "robô|número" -> { url, until, none?, failed? }
  const bots = new Map(); // robô -> { queue, running, day, used, failsInRow, coldUntil }
  const keyOf = (bot, phone) => `${bot}|${phone}`;
  const today = () => new Date(now()).toISOString().slice(0, 10);
  const stateOf = (bot) => {
    let b = bots.get(bot);
    if (!b) bots.set(bot, (b = { queue: new Set(), running: false, day: today(), used: 0, failsInRow: 0, coldUntil: 0 }));
    if (b.day !== today()) { b.day = today(); b.used = 0; }
    return b;
  };
  // A resposta vencida continua no mapa só para lembrar que já tinha sido "sem foto".
  const read = (key) => { const hit = known.get(key); return hit && hit.until > now() ? hit : null; };
  const put = (key, entry) => {
    known.delete(key); known.set(key, entry);
    while (known.size > maxEntries) known.delete(known.keys().next().value);
  };
  /* A Evolution responde "sem foto" também quando a consulta falha. Por isso a primeira resposta vazia vale 30 min; só a segunda seguida vale 24 h. */
  const rememberNone = (key) => { const again = known.get(key)?.none; put(key, { url: null, none: true, until: now() + (again ? 24 * HOUR : HOUR / 2) }); };

  async function run(bot, b) {
    if (b.running) return;
    b.running = true;
    try {
      while (b.queue.size) {
        stateOf(bot);
        if (b.used >= perDay || b.coldUntil > now()) { b.queue.clear(); break; }
        const phone = b.queue.values().next().value, key = keyOf(bot, phone);
        let url = null, failed = 0, cut = false; const tries = forms(phone);
        for (const [i, form] of tries.entries()) {
          if (i) await wait(gapMs + Math.random() * jitterMs);
          // Desligado no meio (fila esvaziada) ou limite do dia: não dá para concluir nada sobre este número.
          if (!b.queue.has(phone) || b.used >= perDay) { cut = true; break; }
          b.used += 1;
          try { url = safePhotoUrl(await lookup(bot, form)); b.failsInRow = 0; } catch (e) { if (e?.httpStatus !== 400) { failed += 1; b.failsInRow += 1; } }
          if (url || b.failsInRow >= maxFails) break;
        }
        if (!b.queue.delete(phone) || cut) continue;
        if (url) put(key, { url, until: keepUntil(url, now()) });
        else if (failed) put(key, { url: null, failed: true, until: now() + HOUR / 2 });
        else rememberNone(key);
        // Um número sem resposta não para os outros; várias falhas seguidas, sim: espera 10 min em vez de insistir.
        if (b.failsInRow >= maxFails) { b.failsInRow = 0; b.coldUntil = now() + 600_000; b.queue.clear(); break; }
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
    /** Resumo para a tela WhatsApp: quantas acharam foto, quantas não, quantas falharam e se está em pausa. */
    stats(bot) {
      const b = stateOf(bot); const out = { found: 0, none: 0, failed: 0, waiting: b.queue.size, paused: b.coldUntil > now(), dayLimit: b.used >= perDay };
      for (const [key, hit] of known) if (key.startsWith(`${bot}|`)) out[hit.url ? "found" : hit.failed ? "failed" : "none"] += 1;
      return out;
    },
    /** Desligou as fotos ou desconectou: esquece tudo deste robô. */
    forget(bot) {
      const b = bots.get(bot);
      b?.queue.clear();
      for (const key of known.keys()) if (key.startsWith(`${bot}|`)) known.delete(key);
    },
  };
}
