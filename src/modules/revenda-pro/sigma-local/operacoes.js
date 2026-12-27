/*
 * Operações no Sigma aberto. Só entra aqui o que o mapa das telas confirmou.
 *
 * clientes: abre #/customers e lê a resposta que a PRÓPRIA tela recebeu (GET /api/customers). Nós não montamos o pedido nem tocamos na
 * sessão. Se a tela não trouxer todos de uma vez, rolamos até o fim; o que faltar aparece como lista parcial, nunca como completa.
 */
import { passwordShown } from "./navegador.js";

const EXPIRED = { ok: false, login: true, reason: "A sessão do Sigma expirou. Entre de novo na janela dele." };
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const FIRST_MS = 30_000; const MORE_MS = 90_000; const QUIET_MS = 3_500;
const word = (v, n) => String(v ?? "").trim().slice(0, n);
const seconds = (v) => { const t = v ? Date.parse(v) : NaN; return Number.isFinite(t) ? Math.floor(t / 1000) : null; };

/** Só o que o Revenda Pro mostra. A resposta do Sigma também tem senha, telefone e link: ficam aqui. */
export const clientView = (c) => ({ username: word(c.username, 128), name: word(c.name, 160), until: seconds(c.expires_at), status: word(c.status, 30), trial: c.is_trial === "YES",
  package: word(c.package, 160), server: word(c.server, 160), screens: Math.min(Math.max(Math.trunc(Number(c.connections)) || 0, 0), 999) });

export async function readClients(page, { origin, firstMs = FIRST_MS, moreMs = MORE_MS, quietMs = QUIET_MS }) {
  const found = new Map(); let total = null; let answered = 0; let refused = null; let odd = false; let at = 0; const pending = new Set();
  const read = async (r) => {
    const u = new URL(r.url()); if (r.request().method() !== "GET" || !/\/api\/customers\/?$/.test(u.pathname)) return;
    if (r.status() !== 200) { refused = r.status(); return; }
    const j = await r.json().catch(() => null);
    if (!Array.isArray(j?.data)) { odd = true; return; }
    for (const c of j.data) if (c?.id != null && c.username && !c.deleted_at) found.set(String(c.id), clientView(c));
    if (Number.isInteger(Number(j.meta?.total)) && j.meta?.total != null) total = Number(j.meta.total);
    answered += 1; at = Date.now();
  };
  const on = (r) => { const p = read(r).catch(() => { odd = true; }).finally(() => pending.delete(p)); pending.add(p); };
  page.on("response", on);
  try {
    if (/#\/customers\/?$/.test(page.url())) await page.reload({ waitUntil: "domcontentloaded" }); else await page.goto(`${origin}/#/customers`, { waitUntil: "domcontentloaded" });
    const start = Date.now();
    while (!answered && !refused && !odd && Date.now() - start < firstMs) { await sleep(150); if (!answered && await passwordShown(page)) return EXPIRED; } // sem sessão, a tela volta para o login e nem pede a lista
    await Promise.all([...pending]);
    if (refused === 401) return EXPIRED;
    if (refused) return { ok: false, reason: `O Sigma recusou a lista de clientes (HTTP ${refused}).` };
    if (odd) return { ok: false, reason: "O Sigma mandou a lista de clientes num formato que não reconhecemos." };
    if (!answered) return { ok: false, reason: "A tela de clientes do Sigma não carregou a tempo." };
    while (total != null && found.size < total && Date.now() - start < moreMs && Date.now() - at < quietMs) {
      await page.evaluate(() => { for (const e of document.querySelectorAll("*")) if (e.scrollHeight > e.clientHeight + 40) e.scrollTop = e.scrollHeight; }).catch(() => {});
      await sleep(400); await Promise.all([...pending]);
      if (refused) break; // o que já veio vale, como parcial
    }
    return { ok: true, clients: [...found.values()], total: total ?? null };
  } catch (e) { return { ok: false, reason: page.isClosed() ? "A janela do Sigma foi fechada." : `A tela do Sigma não abriu (${e?.name || "erro"}).` }; }
  finally { page.off("response", on); }
}
