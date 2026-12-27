/*
 * Operações no Sigma aberto. Só entra aqui o que o mapa das telas confirmou, e tudo é feito pela interface: menus, janelas e botões.
 *
 * Consultas: abrimos a tela e lemos a resposta que a PRÓPRIA tela recebeu. Não montamos pedidos nem tocamos na sessão.
 * Alterações (renovar, teste): antes de apertar o botão final, liberamos no guard (mapa-tela.js) um único pedido, com o cliente e o pacote
 * certos. Clicar não é sucesso: depois, a lista é lida de novo e só o vencimento novo, ou o cliente novo nela, confirma.
 *   ok: false            nada saiu daqui, ou o Sigma recusou com clareza;
 *   ok: false, unsure    o pedido saiu e não deu para confirmar. Nunca é repetido sozinho.
 */
import { passwordShown } from "./navegador.js";

const EXPIRED = { ok: false, login: true, reason: "A sessão do Sigma expirou. Entre de novo na janela dele." };
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const FIRST_MS = 30_000; const MORE_MS = 90_000; const QUIET_MS = 3_500; const STEP_MS = 12_000; const ANSWER_MS = 45_000; const HALF_DAY = 43_200;
const word = (v, n) => String(v ?? "").trim().slice(0, n);
const flat = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const seconds = (v) => { const t = v ? Date.parse(v) : NaN; return Number.isFinite(t) ? Math.floor(t / 1000) : null; };
const exact = (t) => new RegExp(`^\\s*${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`);
const no = (reason, more = {}) => ({ ok: false, reason, ...more });
class Halt extends Error { constructor(result) { super(result.reason); this.result = result; } }
const halt = (reason, more) => { throw new Halt(no(reason, more)); };

/** Só o que o Revenda Pro mostra. A resposta do Sigma também tem senha, telefone e link: ficam aqui. */
export const clientView = (c) => ({ username: word(c.username, 128), name: word(c.name, 160), until: seconds(c.expires_at), status: word(c.status, 30), trial: c.is_trial === "YES",
  package: word(c.package, 160), server: word(c.server, 160), screens: Math.min(Math.max(Math.trunc(Number(c.connections)) || 0, 0), 999) });

/** Abre uma tela do zero: dados de agora e nenhuma janela esquecida de uma operação anterior. */
async function visit(page, origin, route) { await page.goto("about:blank"); await page.goto(`${origin}/#${route}`, { waitUntil: "domcontentloaded" }); }
/** Escuta uma consulta da tela. `take(json, url)` guarda o que interessa e devolve false se o formato for outro. */
function listen(page, path, take) {
  const s = { answered: 0, refused: null, odd: false, at: 0, pending: new Set() };
  const read = async (r) => {
    const u = new URL(r.url()); if (r.request().method() !== "GET" || !path.test(u.pathname)) return;
    if (r.status() !== 200) { s.refused = r.status(); return; }
    if (take(await r.json().catch(() => null), u) === false) { s.odd = true; return; }
    s.answered += 1; s.at = Date.now();
  };
  const on = (r) => { const p = read(r).catch(() => { s.odd = true; }).finally(() => s.pending.delete(p)); s.pending.add(p); };
  page.on("response", on); s.off = () => page.off("response", on); s.settle = () => Promise.all([...s.pending]); return s;
}
async function first(page, s, what, ms) {
  const start = Date.now();
  while (!s.answered && !s.refused && !s.odd && Date.now() - start < ms) { await sleep(150); if (!s.answered && await passwordShown(page)) throw new Halt(EXPIRED); } // sem sessão, a tela volta para o login e nem pede a lista
  await s.settle();
  if (s.refused === 401) throw new Halt(EXPIRED);
  if (s.refused) halt(`O Sigma recusou ${what} (HTTP ${s.refused}).`);
  if (s.odd) halt(`O Sigma mandou ${what} num formato que não reconhecemos.`);
  if (!s.answered) halt(`A tela do Sigma não trouxe ${what} a tempo.`);
}
const safely = (page, fn) => fn().catch((e) => (e instanceof Halt ? e.result : no(page.isClosed() ? "A janela do Sigma foi fechada." : `A tela do Sigma não respondeu como esperado (${e?.name || "erro"}).`)));

/** Abre a lista de clientes e devolve { found: Map(id → cliente como veio), total, s }. Quem chama fecha com s.off(). */
async function openList(page, { origin, firstMs = FIRST_MS }) {
  const box = { found: new Map(), total: null, searched: null };
  box.s = listen(page, /\/api\/customers\/?$/, (j, u) => {
    if (!Array.isArray(j?.data)) return false;
    for (const c of j.data) if (c?.id != null && c.username && !c.deleted_at) box.found.set(String(c.id), c);
    if (u.searchParams.get("username")) box.searched = u.searchParams.get("username"); else if (j.meta?.total != null && Number.isInteger(Number(j.meta.total))) box.total = Number(j.meta.total);
    return true;
  });
  try { await visit(page, origin, "/customers"); await first(page, box.s, "a lista de clientes", firstMs); return box; } catch (e) { box.s.off(); throw e; }
}

export const readClients = (page, { origin, firstMs, moreMs = MORE_MS, quietMs = QUIET_MS }) => safely(page, async () => {
  const box = await openList(page, { origin, firstMs }); const { found, s } = box;
  const missing = () => box.total != null && found.size < box.total && !s.refused;
  try {
    const end = Date.now() + moreMs;
    // A tela traz 20 por vez. Ela tem um seletor de quantos mostrar (#items-per-page): usamos a maior opção.
    if (missing()) await mostPerPage(page).then(async (picked) => { const n = s.answered; for (let i = 0; picked && i < 40 && s.answered === n; i += 1) await sleep(200); }, () => {});
    s.at = Date.now();
    while (missing() && Date.now() < end && Date.now() - s.at < quietMs) {
      await page.evaluate(() => { for (const e of document.querySelectorAll("*")) if (e.scrollHeight > e.clientHeight + 40) e.scrollTop = e.scrollHeight; }).catch(() => {});
      await sleep(400); await s.settle();
    }
    return { ok: true, clients: [...found.values()].map(clientView), total: box.total }; // o que faltar aparece como lista parcial
  } finally { s.off(); }
});
async function mostPerPage(page) {
  const field = page.locator("#items-per-page"); if (!await field.count()) return false;
  await field.click({ timeout: 4_000 }); const options = page.locator('[role="option"]:visible'); await options.first().waitFor({ timeout: 4_000 });
  const values = (await options.allTextContents()).map((t) => (/^\s*\d+\s*$/.test(t) ? Number(t) : 0)); const best = Math.max(...values);
  if (!(best > 20)) { await page.keyboard.press("Escape"); return false; }
  await options.nth(values.indexOf(best)).click({ timeout: 4_000 }); return true;
}

/** Um cliente só, pelo usuário idêntico. Se não veio na primeira página, usa o campo Pesquisar da tela e confere que ela pesquisou mesmo. */
async function findClient(page, box, username) {
  const hit = () => [...box.found.values()].filter((c) => String(c.username) === username);
  if (!hit().length && box.total != null && box.found.size < box.total) {
    const field = page.locator('input[placeholder="Pesquisar"]:visible').first();
    if (await field.count()) { await field.fill(username); for (let i = 0; i < 40 && box.searched !== username; i += 1) await sleep(200); await box.s.settle(); }
  }
  const all = hit();
  if (all.length > 1) halt(`Há mais de um cliente com o usuário ${username} no Sigma. Faça direto nele.`);
  return all[0] || null;
}
const dialogOf = (page, title) => page.locator('[role="dialog"]:visible, dialog[open]:visible, .modal.show:visible').filter({ has: page.locator('h1, h2, h3, [role="heading"]').filter({ hasText: exact(title) }) }).last();
const reach = async (locator, what, ms = STEP_MS) => { try { await locator.first().waitFor({ state: "visible", timeout: ms }); } catch { halt(`Não achei ${what} na tela do Sigma. Nada foi alterado.`); } return locator.first(); };
async function press(locator, what, ms = STEP_MS) { const b = await reach(locator, what, ms); try { await b.click({ timeout: ms }); } catch { halt(`O Sigma não liberou ${what}. Nada foi alterado.`); } }

/**
 * Aperta o botão final com um único pedido liberado e espera a resposta do Sigma. Devolve { status, json }.
 * `rehearse`: ensaio. Faz tudo, confere o pedido e barra o envio: { ok: true, rehearsed: true }.
 * Limite conhecido: se a conexão cair sem nenhum byte de resposta, o próprio Chrome pode reenviar o pedido por baixo, como faria com uma
 * pessoa. Por isso a tela mostra o vencimento de antes e o de depois.
 * Daqui para a frente, erro depois de o pedido sair é sempre "não confirmado".
 */
async function send(page, gate, permit, click, answerMs = ANSWER_MS, rehearse = false) {
  let passed = false; const check = (b) => { const why = permit.check(b); if (why || !rehearse) return why; passed = true; return "ensaio"; };
  gate.permit = { used: false, refused: "", ...permit, check }; let got = null; let dead = false;
  const mine = (r) => r.method() === permit.method && permit.path.test(new URL(r.url()).pathname);
  const on = async (r) => { if (mine(r.request()) && gate.permit?.used) { const json = await r.json().catch(() => null); got ||= { status: r.status(), json }; } };
  const failed = (r) => { if (mine(r) && gate.permit?.used) dead = true; };
  page.on("response", on); page.on("requestfailed", failed);
  try {
    try { await click(); } catch (e) { if (!gate.permit.used) throw e; }
    for (let t = Date.now(); !gate.permit.used && !gate.permit.refused && Date.now() - t < 8_000 && !page.isClosed();) await sleep(100);
    if (passed) throw new Halt({ ok: true, rehearsed: true });
    if (!gate.permit.used) halt(gate.permit.refused ? `Parei antes de enviar: ${gate.permit.refused}. Nada foi alterado.` : "O Sigma não enviou o pedido depois do botão. Nada foi alterado.");
    for (let t = Date.now(); !got && !dead && Date.now() - t < answerMs && !page.isClosed();) await sleep(150);
    return got || { status: 0, json: null };
  } finally { gate.permit = null; page.off("response", on); page.off("requestfailed", failed); }
}
const saidOf = (r) => flat(Object.values(r.json?.errors || {}).flat()[0] || r.json?.message || "").replace(/https?:\/\/\S+/g, "").slice(0, 160);
const refusedBy = (r, what) => no(`O Sigma recusou ${what} (HTTP ${r.status})${saidOf(r) ? `: ${saidOf(r)}` : ""}.`, r.status === 401 ? { login: true } : {});

/** Renova no pacote que o cliente já tem: menu Ações → Renovar → botão Renovar. */
export const renewClient = (page, gate, { origin, username, answerMs, rehearse, waits = [0, 3_000, 6_000], ...times }) => safely(page, async () => {
  let before; let id;
  const box = await openList(page, { origin, ...times });
  try {
    const c = await findClient(page, box, username); if (!c) halt(`Não achei o usuário ${username} na lista do Sigma. Nada foi alterado.`);
    before = seconds(c.expires_at); id = String(c.id); const packageId = String(c.package_id ?? "");
    if (!before) halt("Este cliente não tem vencimento no Sigma. Renove direto nele.");
    if (c.is_trial === "YES") halt("Este cliente ainda é um teste: para renovar é preciso escolher o pacote no Sigma. Nada foi alterado.");
    const table = page.locator("button:visible").filter({ hasText: exact("Mudar para Tabela") }); if (await table.count()) await table.first().click({ timeout: STEP_MS });
    const row = page.locator("tbody tr:visible").filter({ has: page.locator("td *").filter({ hasText: exact(username) }) });
    await reach(row, `a linha de ${username}`); if (await row.count() !== 1) halt(`Há mais de uma linha com ${username} na tela. Nada foi alterado.`);
    await press(row.locator('button[aria-haspopup="menu"]:visible'), "o botão Ações do cliente");
    await press(page.locator('[role="menuitem"]:visible').filter({ hasText: exact("Renovar") }), "a opção Renovar no menu");
    const dialog = await reach(dialogOf(page, "Renovar"), "a janela Renovar"); const button = dialog.locator('button[type="submit"]').filter({ hasText: exact("Renovar") });
    await reach(button, "o botão Renovar"); for (let i = 0; i < 75 && !await button.isEnabled(); i += 1) await sleep(200); // fica desligado até o Sigma calcular os créditos
    if (!await button.isEnabled()) halt("O Sigma não liberou o botão Renovar para este cliente. Confira os créditos e o pacote dele. Nada foi alterado.");
    const r = await send(page, gate, { method: "POST", path: new RegExp(`/api/customers/${id.replace(/[^\w-]/g, "")}/renew/?$`),
      check: (b) => (String(b.package_id ?? "") !== packageId ? "o pacote na janela não é o que o cliente tem hoje" : b.connections != null && Number(b.connections) !== Number(c.connections) ? "o número de telas na janela não é o do cliente" : "") }, () => button.click({ timeout: STEP_MS }), answerMs, rehearse);
    if (r.status >= 400 && r.status < 500) return refusedBy(r, "a renovação");
  } finally { box.s.off(); }
  // O pedido saiu: só o vencimento novo, lido de novo na lista, confirma.
  const reached = Math.max(before, Math.floor(Date.now() / 1000)) + HALF_DAY; let seen = null;
  for (const w of waits) {
    await sleep(w);
    const after = await openList(page, { origin, ...times }).then(async (b) => { try { return await findClient(page, b, username); } finally { b.s.off(); } }).catch(() => null);
    seen = after && String(after.id) === id ? seconds(after.expires_at) : seen;
    if (seen && seen >= reached) return { ok: true, renewed: { username, before, until: seen } };
  }
  return no(seen ? "O pedido de renovação saiu, mas o vencimento no Sigma não mudou. Confira nele antes de tentar de novo." : "O pedido de renovação saiu, mas não consegui conferir. Veja no Sigma antes de tentar de novo.", { unsure: true });
});

/** Tela inicial: os pacotes de teste (GET /api/servers) que têm botão em Teste Rápido, com nome sem repetição. */
async function openTests(page, { origin, firstMs = FIRST_MS }) {
  const packs = new Map();
  const s = listen(page, /\/api\/servers\/?$/, (j) => { if (!Array.isArray(j?.data)) return false; for (const v of j.data) for (const p of v.packages || []) if (p?.id != null && p.is_trial === "YES") packs.set(String(p.id), { id: String(p.id), name: flat(p.name).slice(0, 160), server: word(p.server || v.name, 160), serverId: String(p.server_id || v.id) }); return true; });
  try {
    await visit(page, origin, "/dashboard"); await first(page, s, "os pacotes de teste", firstMs);
    const buttons = page.locator("button:visible"); let texts = []; const known = (p) => texts.filter((t) => t === p.name).length === 1 && [...packs.values()].filter((x) => x.name === p.name).length === 1;
    for (let i = 0; i < 40; i += 1) { texts = (await buttons.allTextContents()).map(flat); if ([...packs.values()].some(known)) break; await sleep(250); }
    return [...packs.values()].filter(known).map((p) => ({ ...p, button: page.locator("button:visible").filter({ hasText: exact(p.name) }) }));
  } finally { s.off(); }
}
export const readTests = (page, times) => safely(page, async () => {
  const list = await openTests(page, times);
  return list.length ? { ok: true, tests: list.slice(0, 200).map(({ id, name, server }) => ({ id, name, server })) } : no("Não achei botões de Teste Rápido na tela inicial do Sigma. Veja se eles estão ocultos.");
});
/** Cria um teste pelo botão de Teste Rápido. O Sigma escolhe o usuário e a senha. */
export const createTest = (page, gate, { origin, packageId, answerMs, rehearse, waits = [0, 3_000, 6_000], ...times }) => safely(page, async () => {
  const p = (await openTests(page, { origin, ...times })).find((x) => x.id === packageId);
  if (!p) halt("Este teste não está mais na tela inicial do Sigma. Atualize a lista de testes. Nada foi criado.");
  const r = await send(page, gate, { method: "POST", path: /\/api\/customers\/?$/,
    check: (b) => (String(b.package_id ?? "") !== p.id || String(b.server_id ?? "") !== p.serverId ? "o pacote que o Sigma ia usar não é o escolhido" : b.trial_hours == null ? "o Sigma não marcou o pedido como teste" : "") }, () => p.button.click({ timeout: STEP_MS }), answerMs, rehearse);
  if (r.status >= 400 && r.status < 500) return refusedBy(r, "o teste");
  const made = r.json?.data || {}; const username = word(made.username, 128);
  if (!username) return no("O pedido de teste saiu, mas o Sigma não informou o usuário criado. Veja a lista nele antes de criar outro.", { unsure: true });
  for (const w of waits) {
    await sleep(w);
    const c = await openList(page, { origin, ...times }).then(async (b) => { try { return await findClient(page, b, username); } finally { b.s.off(); } }).catch(() => null);
    if (c && c.is_trial === "YES") return { ok: true, trial: { username, password: word(c.password || made.password, 128), until: seconds(c.expires_at), package: p.name } };
  }
  return no(`O Sigma respondeu que criou o teste ${username}, mas ele não apareceu na lista. Confira antes de criar outro.`, { unsure: true });
});
