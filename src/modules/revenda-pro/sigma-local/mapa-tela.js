/*
 * Mapa das telas do Sigma: menus, títulos, campos, botões e colunas que existem de verdade. É dele que saem os seletores das operações.
 *
 * Quem navega é a pessoa. Durante o mapa, todo pedido que poderia mudar algo no painel é barrado neste navegador (guard): se ela apertar
 * "Salvar" sem querer, nada é gravado, e o mapa ainda anota para onde o pedido iria.
 * Não entram: valor de campo, conteúdo de tabela, endereço do painel, senha, cookie ou token. O que aparece em tabelas e campos é usado
 * só na memória, para apagar o nome do cliente de títulos como "Renovar Fulano". Mesmo assim, vale ler o arquivo antes de mandar.
 */
/** Roda dentro da página. */
function readScreen() {
  const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== "hidden"; };
  const clean = (t) => String(t || "").replace(/\s+/g, " ").trim().slice(0, 60);
  const all = (root, q) => [...root.querySelectorAll(q)].filter(shown);
  /** Rótulo escrito perto do campo, sem ligação formal: sobe poucos níveis, sem passar para o campo vizinho. */
  const near = (e) => {
    for (let p = e.parentElement, n = 0; p && n < 6; p = p.parentElement, n += 1) {
      if (p.querySelectorAll("input,select,textarea").length > 1) return "";
      const t = p.querySelector("label,.form-label,.col-form-label"); if (t?.textContent.trim()) return t.textContent;
    }
    return "";
  };
  const label = (e) => clean(e.getAttribute("aria-label") || (e.id && document.querySelector(`label[for="${CSS.escape(e.id)}"]`)?.textContent) || e.closest("label")?.textContent || e.closest(".el-form-item")?.querySelector(".el-form-item__label")?.textContent || near(e));
  const attrs = (e) => Object.fromEntries(["id", "name", "type", "role", "placeholder", "autocomplete", "data-testid", "aria-haspopup"].map((k) => [k, clean(e.getAttribute(k))]).filter(([, v]) => v));
  /** Um cartão da lista: a repetição mais próxima de um botão de menu. Só a estrutura; o texto vira tamanho. */
  const card = (root) => {
    const cls = (e) => (e.getAttribute("class") || "").split(/\s+/).filter((c) => /^[a-z][\w-]{2,40}$/i.test(c)).slice(0, 6).join(".");
    for (const b of all(root, "[aria-haspopup=menu]")) for (let e = b; e && e !== root; e = e.parentElement) {
      const same = [...(e.parentElement?.children || [])].filter((x) => x.tagName === e.tagName && x.className === e.className);
      if (same.length > 1 && e.textContent.trim().length > 8) return { count: same.length, tag: e.tagName.toLowerCase(), class: cls(e), parts: [...e.querySelectorAll("*")].filter((x) => shown(x) && (!x.children.length || /^(button|a)$/i.test(x.tagName))).slice(0, 60)
        .map((x) => ({ tag: x.tagName.toLowerCase(), class: cls(x), parent: cls(x.parentElement), label: clean(x.getAttribute("aria-label") || x.title), chars: x.textContent.trim().length, ...(x.getAttribute("role") ? { role: x.getAttribute("role") } : {}), ...(x.getAttribute("aria-haspopup") ? { "aria-haspopup": x.getAttribute("aria-haspopup") } : {}) })) };
    }
    return null;
  };
  const pages = (root) => all(root, ".el-pagination, [aria-label*=pagina i], nav[class*=paginat i]").map((e) => ({ class: clean(e.className), buttons: all(e, "button,li").map((b) => clean(b.getAttribute("aria-label") || b.className)).slice(0, 20) }));
  const inRow = (e) => !!e.closest("tbody, [role=rowgroup] [role=row]");
  const button = (e) => ({ tag: e.tagName.toLowerCase(), text: inRow(e) ? "" : clean(e.textContent), label: label(e) || clean(e.title), ...attrs(e), ...(e.disabled ? { disabled: true } : {}) });
  const unique = (list) => [...new Map(list.map((x) => [JSON.stringify(x), x])).values()].slice(0, 80);
  const part = (root) => ({
    card: card(root), pagination: pages(root),
    titles: unique(all(root, "h1,h2,h3,[role=heading]").filter((e) => !inRow(e)).map((e) => clean(e.textContent))),
    fields: unique(all(root, "input,select,textarea,[role=combobox],[contenteditable=true]").filter((e) => !inRow(e)).map((e) => ({ tag: e.tagName.toLowerCase(), label: label(e), ...attrs(e), ...(e.required ? { required: true } : {}) }))),
    buttons: unique(all(root, "button,[role=button],[role=menuitem],[role=tab],input[type=submit]").filter((e) => !inRow(e)).map(button)),
    tables: all(root, "table,[role=table],[role=grid]").map((t) => ({ columns: all(t, "thead th,[role=columnheader]").map((e) => clean(e.textContent)), rows: all(t, "tbody tr,[role=rowgroup] [role=row]").length,
      rowButtons: unique(all(t, "tbody tr:first-child button, tbody tr:first-child a, tbody tr:first-child [role=button]").map((e) => ({ tag: e.tagName.toLowerCase(), label: clean(e.getAttribute("aria-label") || e.title), icon: clean(e.querySelector("svg")?.getAttribute("class") || e.querySelector("i")?.className) }))) })),
  });
  const dialogs = all(document, "[role=dialog],[role=alertdialog],dialog[open],.modal.show");
  const menu = unique(all(document, "nav a, aside a, [role=navigation] a").map((e) => ({ text: clean(e.textContent), to: (e.getAttribute("href") || "").replace(/^https?:\/\/[^/]+/, "") })));
  const cells = [...document.querySelectorAll("tbody td, [role=cell], [role=gridcell]")].filter((e) => !e.querySelector("button,[role=button]")).map((e) => clean(e.textContent));
  const values = [...document.querySelectorAll("input:not([type=password]):not([type=checkbox]):not([type=radio]):not([type=submit]),textarea")].map((e) => clean(e.value));
  return { private: [...new Set([...cells, ...values])].filter((t) => t.length > 3).slice(0, 3000), hash: location.hash || location.pathname, menu, main: part(document.querySelector("main") || document.body), dialogs: dialogs.map(part),
    openMenus: all(document, "[role=menu]").map((m) => all(m, "[role=menuitem],li").map((e) => clean(e.textContent))).filter((x) => x.length) };
}

const idLike = (p) => !/^[a-z]+(-[a-z]+)+$/.test(p) && (/\d/.test(p) || p.length > 24 || /[@%]/.test(p) || (/[A-Z]/.test(p) && /[a-z]/.test(p) && p.length > 7));
/** /customers/aB3xY9kL/edit → /customers/{id}/edit, sem a consulta. */
export const plainRoute = (r) => String(r || "").split("?")[0].split("/").map((p) => (idLike(p) ? "{id}" : p)).join("/");
/** Último filtro, sobre o texto pronto. */
export function scrubMap(value, secrets = []) {
  let t = JSON.stringify(value);
  for (const s of secrets.filter((x) => x && x.length > 3)) t = t.split(JSON.stringify(s).slice(1, -1)).join("<painel>");
  t = t.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>").replace(/https?:\/\/[^\s"\\]+/g, "<endereço>").replace(/eyJ[\w-]{8,}[\w.-]*/g, "<token>").replace(/\+?\d[\d ().-]{5,}\d/g, "<número>").replace(/R\$\s?[\d.,]+/g, "R$ <valor>");
  return JSON.parse(t);
}

/** Tira de títulos e rótulos o que também aparece como dado (célula ou valor de campo). Nomes de coluna ficam. */
export function hideData(screens, data) {
  const list = [...data].sort((a, b) => b.length - a.length);
  const hide = (t) => list.reduce((x, d) => x.split(d).join("<dado>"), t);
  const part = (p) => ({ ...p, titles: p.titles.map(hide), fields: p.fields.map((f) => ({ ...f, ...(f.label ? { label: hide(f.label) } : {}), ...(f.placeholder ? { placeholder: hide(f.placeholder) } : {}) })), buttons: p.buttons.map((b) => ({ ...b, text: hide(b.text), label: hide(b.label) })) });
  return screens.map((s) => ({ ...s, ...(s.openMenus ? { openMenus: s.openMenus.map((m) => m.map(hide)) } : {}), menu: s.menu.map((m) => ({ ...m, text: hide(m.text) })), main: part(s.main), dialogs: s.dialogs.map(part) }));
}

const READ = new Set(["GET", "HEAD", "OPTIONS"]);
const SUM = /\/api\/customers\/([^/]+\/)?calculate-[a-z-]+\/?$/; // só conta (preço, créditos); sem ela a janela do Sigma não libera os botões
const ENTRY = /\/api\/auth\/(?!.*(update|password|profile|enable|disable))[\w/-]+$|\/(challenge|redeem)\/?$/; // entrar, sair, renovar a sessão e o código em duas etapas
/**
 * Barra no navegador o que não é leitura. Devolve a lista do que foi barrado: método, rota e nomes dos campos.
 * `gate.permit`: UMA gravação liberada, { method, path, check(corpo) → motivo da recusa ou "" }. Passa uma vez só, e só se o corpo for o
 * esperado; clique repetido, reenvio da tela ou outro cliente ficam barrados aqui, antes de sair do computador.
 */
export async function guard(context, gate = {}) {
  const stopped = [];
  await context.route("**/*", async (route) => {
    const req = route.request(); const path = new URL(req.url()).pathname;
    if (READ.has(req.method()) || ENTRY.test(path) || SUM.test(path)) return route.fallback();
    const p = gate.permit;
    if (p && !p.used && p.method === req.method() && p.path.test(path)) {
      let body = null; try { body = req.postDataJSON(); } catch { /* fica null e é recusado */ }
      const why = body && typeof body === "object" ? p.check(body) : "o Sigma montou o pedido de um jeito que não reconhecemos";
      if (!why) { p.used = true; return route.fallback(); }
      p.refused = why;
    }
    let fields = []; try { fields = Object.keys(req.postDataJSON() || {}).filter((k) => /^[\w-]{1,40}$/.test(k)); } catch { /* corpo que não é formulário */ }
    const item = { method: req.method(), route: plainRoute(path), fields };
    if (stopped.length < 200 && !stopped.some((x) => JSON.stringify(x) === JSON.stringify(item))) stopped.push(item);
    return route.abort("blockedbyclient");
  });
  return stopped;
}

/** Fotografa a estrutura da tela sempre que ela muda, até `until()` ou a janela fechar. */
export async function mapScreens(page, { origin, until, say = () => {}, every = 700 }) {
  const screens = new Map(); const data = new Set(); let last = ""; let steady = "";
  while (!page.isClosed() && !until()) {
    const now = await page.evaluate(readScreen).catch(() => null); const text = now && JSON.stringify(now);
    for (const d of now?.private || []) if (data.size < 20_000) data.add(d);
    if (now && text === steady && text !== last) { // parada por uma volta: não anota tela carregando
      last = text; const route = plainRoute(now.hash);
      const safe = scrubMap({ route, menu: now.menu.map((m) => ({ ...m, to: plainRoute(m.to) })), openMenus: now.openMenus, main: now.main, dialogs: now.dialogs }, [origin, new URL(origin).host]);
      const key = JSON.stringify([route, safe.openMenus, !!safe.main.card, safe.main.tables.length, safe.main.titles, safe.dialogs.map((d) => [d.titles, d.fields.map((f) => f.label || f.name || f.placeholder)])]);
      if (!screens.has(key) && screens.size < 80) say(`Anotada: ${route}${safe.dialogs.length ? " (janela aberta)" : ""}`);
      if (screens.has(key) || screens.size < 80) screens.set(key, safe);
    }
    steady = text || "";
    await new Promise((ok) => setTimeout(ok, every));
  }
  return hideData([...screens.values()], data);
}

/** Consultas que as telas fazem: método, rota e nomes dos parâmetros e campos. Nenhum valor. */
export function mapReads(context) {
  const seen = new Map();
  context.on("response", async (r) => {
    const req = r.request(); const u = new URL(req.url()); if (req.method() !== "GET" || !/\/api\//.test(u.pathname) || seen.size > 150) return;
    const j = await r.json().catch(() => null); const row = Array.isArray(j?.data) ? j.data[0] : j?.data; const names = (o) => (o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o).filter((k) => /^[a-z][a-z_]{1,40}$/i.test(k)).slice(0, 80) : []);
    if (j) seen.set(plainRoute(u.pathname), { route: plainRoute(u.pathname), status: r.status(), query: [...new Set(u.searchParams.keys())], fields: names(row), meta: names(j.meta) });
  });
  return seen;
}
