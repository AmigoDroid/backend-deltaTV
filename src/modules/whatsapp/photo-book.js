/**
 * Regras e fila das fotos de perfil do WhatsApp. Não conhece HTTP nem banco, para poder ser testado sozinho.
 *  - um número por vez em cada robô, com intervalo; quem está na tela passa na frente da busca adiantada;
 *  - limite por dia, com uma parte reservada para quem está na tela;
 *  - cada cliente é consultado uma vez só; o link vence (`oe`, em hexadecimal) e se renova quando a Evolution manda um novo.
 */
const MIN = 60_000, DAY = 1440 * MIN;

/** Só aceita imagem do próprio WhatsApp, por HTTPS. */
export function safePhotoUrl(value) {
  try {
    const u = new URL(String(value || ""));
    return u.protocol === "https:" && !u.username && !u.password && /(^|\.)whatsapp\.net$/.test(u.hostname) ? u.href : null;
  } catch { return null; }
}

/** Quando o link deixa de abrir, em ms, ou null se ele não disser. */
export function expiryOf(url) {
  const oe = /[?&]oe=([0-9a-f]{8})(&|$)/i.exec(url || "")?.[1];
  return oe ? Number.parseInt(oe, 16) * 1000 : null;
}

const BR_MOBILE = /^55(\d\d)9?([6-9]\d{7})$/;
/** Um celular do Brasil com ou sem o nono dígito é a mesma pessoa: guarda sempre sem o 9. */
export const phoneKey = (digits) => String(digits || "").replace(BR_MOBILE, "55$1$2");

/**
 * Endereços a tentar. A Evolution tira o nono dígito por conta própria (DDD 31 em diante); mandando o endereço completo ela não mexe.
 * Começa pelo que já funcionou (`jid`), depois a forma mais comum do DDD e por fim a outra.
 */
export function addressesOf(phone, jid = null) {
  const m = BR_MOBILE.exec(phone);
  const list = m ? [`55${m[1]}${m[2]}`, `55${m[1]}9${m[2]}`] : [phone];
  if (m && Number(m[1]) < 31) list.reverse();
  return [...new Set([jid, ...list.map((n) => `${n}@s.whatsapp.net`)].filter(Boolean))];
}

/**
 * O que guardar depois de uma consulta ou de um aviso da Evolution. `before`: o que já estava guardado (ou null).
 * Cada cliente é consultado uma vez só (nextCheckAt null). A exceção é a consulta que falhou: tenta mais duas vezes, com um dia entre a 2ª e a 3ª.
 * Vazio pode ser falha da Evolution: a primeira resposta vazia não apaga a foto que já existia; a segunda seguida apaga.
 */
export function afterLookup(before, { url = null, jid = null, failed = false }, now) {
  if (url) return { url, jid, expiresAt: expiryOf(url), misses: 0, failed: false, nextCheckAt: null };
  const kept = { url: before?.url || null, jid: before?.jid || null, expiresAt: before?.expiresAt || null };
  const misses = Math.min(9, (before?.failed === failed ? before.misses : 0) + 1);
  if (failed) return { ...kept, misses, failed: true, nextCheckAt: misses === 1 ? now + 30 * MIN : misses === 2 ? now + DAY : null };
  return { ...(misses > 1 ? { url: null, jid: null, expiresAt: null } : kept), misses, failed: false, nextCheckAt: null };
}

export function createPhotoQueue({ lookup, save, now = Date.now, wait = (ms) => new Promise((r) => setTimeout(r, ms).unref?.()),
  gapMs = 6000, jitterMs = 6000, slowGapMs = 40_000, slowJitterMs = 50_000, perDay = 100, aheadPerDay = 70, maxFails = 4 } = {}) {
  const bots = new Map();
  const today = () => new Date(now()).toISOString().slice(0, 10);
  const stateOf = (bot) => {
    let b = bots.get(bot);
    // front: quem está na tela; back: busca adiantada. Cada um é Map de telefone -> endereços a tentar.
    if (!b) bots.set(bot, (b = { front: new Map(), back: new Map(), running: false, day: today(), used: 0, failsInRow: 0, coldUntil: 0 }));
    if (b.day !== today()) { b.day = today(); b.used = 0; }
    return b;
  };
  const closed = (b) => b.used >= perDay || b.coldUntil > now();

  async function run(bot, b) {
    if (b.running) return;
    b.running = true;
    try {
      while (b.front.size || b.back.size) {
        stateOf(bot);
        if (closed(b)) { b.front.clear(); b.back.clear(); break; }
        const seen = b.front.size > 0;
        if (!seen && b.used >= aheadPerDay) { b.back.clear(); break; }
        const [phone, forms] = (seen ? b.front : b.back).entries().next().value;
        const queued = () => b.front.has(phone) || b.back.has(phone);
        // Na busca adiantada espera mais, mas acorda se alguém abrir a tela.
        const pause = async () => {
          await wait(gapMs + Math.random() * jitterMs);
          for (let left = slowGapMs + Math.random() * slowJitterMs - gapMs; left > 0 && !b.front.size; left -= 500) await wait(500);
        };
        let url = null, jid = null, failed = false, cut = false;
        for (const [i, form] of forms.entries()) {
          if (i) await pause();
          // Desligado no meio (fila esvaziada) ou limite do dia: não dá para concluir nada sobre este número.
          if (!queued() || b.used >= perDay) { cut = true; break; }
          b.used += 1;
          try { url = safePhotoUrl(await lookup(bot, form)); jid = form; b.failsInRow = 0; } catch (e) { if (e?.httpStatus !== 400) { failed = true; b.failsInRow += 1; } }
          if (url || b.failsInRow >= maxFails) break;
        }
        const still = queued();
        if (still && !cut) await save(bot, phone, { url, jid: url ? jid : null, failed: !url && failed }).catch((e) => console.warn("[whatsapp] foto não guardada:", e.message));
        b.front.delete(phone); b.back.delete(phone);
        // Um número sem resposta não para os outros; várias falhas seguidas, sim: espera 10 min em vez de insistir.
        if (b.failsInRow >= maxFails) { b.failsInRow = 0; b.coldUntil = now() + 10 * MIN; b.front.clear(); b.back.clear(); break; }
        if (b.front.size || b.back.size) await pause();
      }
    } finally { b.running = false; }
  }

  return {
    /** items: [{ phone, forms }]. Devolve os telefones que ficaram na fila. */
    add(bot, items, { ahead = false } = {}) {
      const b = stateOf(bot);
      if (closed(b) || (ahead && b.used >= aheadPerDay)) return new Set();
      if (ahead) { for (const i of items) if (!b.front.has(i.phone)) b.back.set(i.phone, i.forms); }
      // A página aberta agora vai na frente das que foram abertas antes.
      else if (items.length) { const old = b.front; b.front = new Map(items.map((i) => [i.phone, i.forms])); for (const [p, f] of old) if (!b.front.has(p)) b.front.set(p, f); for (const i of items) b.back.delete(i.phone); }
      if (b.front.size || b.back.size) void run(bot, b);
      return new Set(items.map((i) => i.phone));
    },
    stats(bot) { const b = stateOf(bot); return { waiting: b.front.size + b.back.size, paused: b.coldUntil > now(), dayLimit: b.used >= aheadPerDay }; },
    /** Consultas já feitas hoje antes de o servidor reiniciar. */
    usedToday(bot, n) { const b = stateOf(bot); b.used = Math.max(b.used, n); },
    forget(bot) { const b = bots.get(bot); b?.front.clear(); b?.back.clear(); },
  };
}
