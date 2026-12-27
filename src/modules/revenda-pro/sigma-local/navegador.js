/*
 * Sigma no navegador do administrador: abre o Chrome instalado neste computador, espera a pessoa entrar e acompanha a sessão.
 *
 * O que fica aqui e não sai: a senha (é digitada pela pessoa na página do Sigma; este programa não pede nem lê), os cookies e o token
 * (ficam na pasta do navegador, neste computador). Para o relatório vão só códigos de resposta e nomes de campos.
 *
 * O navegador não se disfarça: continua se declarando automatizado. O CAP roda sozinho na página; se ele recusar, paramos e dizemos por quê.
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { blockedAt, capAnswer, loginAnswer, NEXT_STEP } from "./estado.js";

const OPEN_MS = 45_000; const FORM_MS = 20_000; const LOGIN_MS = 5 * 60_000;
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;
const fail = (kind, text, extra = {}) => ({ ok: false, kind, text, next: NEXT_STEP[kind] || NEXT_STEP.desconhecido, ...extra });

/** Endereço digitado → origem. Só https, para a senha ir protegida (http só no próprio computador, para testes). */
export function originOf(address) {
  let u; try { u = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`); } catch { throw new Error("Endereço inválido. Ex.: https://seu-painel.com"); }
  if (u.username || u.password) throw new Error("Não coloque usuário e senha no endereço.");
  if (u.protocol !== "https:" && !LOCAL.test(u.hostname)) throw new Error("Use o endereço com https://, para a sua senha ir protegida.");
  return u.origin;
}
/** Uma pasta por painel, só para este programa: não usa nem mexe no perfil normal do Chrome. */
export const profileOf = (origin, base = join(homedir(), ".deltatv", "sigma")) => join(base, createHash("sha256").update(origin).digest("hex").slice(0, 16));

export async function openBrowser({ origin, profile = profileOf(origin), channel = "chrome", executablePath, headless = false, sandbox = true }) {
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const { chromium } = await import("playwright-core");
  try {
    return await chromium.launchPersistentContext(profile, { headless, ...(executablePath ? { executablePath } : { channel }), chromiumSandbox: sandbox, viewport: null, acceptDownloads: false, serviceWorkers: "block" }); // sem service worker, o mapa enxerga e barra todos os pedidos
  } catch (e) {
    const m = String(e?.message || "");
    if (/ProcessSingleton|already in use|existing browser session/i.test(m)) throw new Error("A janela do Sigma deste programa já está aberta. Feche e tente de novo.");
    if (/not found|doesn't exist|ENOENT|is not supported/i.test(m)) throw new Error("Não achei o Google Chrome neste computador. Instale o Chrome, ou use --edge para o Microsoft Edge.");
    throw new Error(`O navegador não abriu: ${m.split("\n")[0].slice(0, 200)}`);
  }
}

const jsonOf = async (r) => { try { return await r.json(); } catch { return null; } };

/**
 * Anota o que acontece na entrada. Conferido no código: a tela de login é /#/sign-in, o login é POST /api/auth/login e a conta é
 * GET /api/auth/me. Os caminhos …/challenge e …/redeem são os do widget oficial do CAP.
 */
export function watch(page, origin) {
  const seen = { document: null, cap: { asked: 0, approved: 0, refused: null, unreachable: false }, login: null, me: null, fields: [], pending: new Set() };
  const wake = new Set(); const ring = () => { for (const f of wake) f(); };
  const kindOf = (req) => {
    let u; try { u = new URL(req.url()); } catch { return ""; }
    if (req.method() === "POST" && /\/challenge\/?$/.test(u.pathname)) return "cap_pedido"; // o CAP pode morar em outro endereço
    if (req.method() === "POST" && /\/redeem\/?$/.test(u.pathname)) return "cap_resposta";
    if (req.method() === "POST" && /\/api\/auth\/login\/?$/.test(u.pathname)) return "login";
    if (req.method() === "GET" && /\/api\/auth\/me\/?$/.test(u.pathname)) return "me";
    return req.isNavigationRequest() && req.frame() === page.mainFrame() && u.origin === origin ? "document" : "";
  };
  const read = async (r) => {
    const req = r.request(); const kind = kindOf(req); const status = r.status();
    if (!kind || (status >= 300 && status < 400)) return;
    if (kind === "document") { seen.document = { status, block: blockedAt(status, r.headers()) }; if (!seen.document.block) seen.login = null; }
    if (kind === "cap_pedido") { if (status < 300) seen.cap.asked += 1; else seen.cap.refused = { reason: `desafio_http_${status}`, automation: false }; }
    if (kind === "cap_resposta") { const a = capAnswer(status, await jsonOf(r)); if (a.ok) { seen.cap.approved += 1; seen.cap.refused = null; } else seen.cap.refused = a; }
    if (kind === "me") seen.me = status;
    if (kind === "login") {
      try { seen.fields = Object.keys(req.postDataJSON() || {}).filter((k) => /^[\w-]{1,40}$/.test(k)); } catch { seen.fields = []; } // só os nomes
      seen.login = { status, ...loginAnswer(status, status < 300 ? "" : (await r.text().catch(() => "")).slice(0, 4000)) }; // no sucesso o corpo tem o token: não lemos
    }
  };
  page.on("response", (r) => { const p = read(r).catch(() => {}).finally(() => { seen.pending.delete(p); ring(); }); seen.pending.add(p); });
  page.on("requestfailed", (req) => { if (/^cap_/.test(kindOf(req))) { seen.cap.unreachable = true; ring(); } });
  page.on("close", ring);
  /** Espera algo mudar, no máximo `ms`. */
  const change = (ms) => new Promise((ok) => { const end = () => { clearTimeout(t); wake.delete(end); ok(); }; const t = setTimeout(end, ms); wake.add(end); });
  return { seen, change };
}

export const passwordShown = (page) => page.locator('input[type="password"]:visible').first().isVisible().catch(() => false);
/** O elemento do widget na página, visível ou não. O modo invisível programado não deixa elemento: aí só os pedidos de rede mostram o CAP. */
const capOnPage = (page) => page.locator("cap-widget").count().then((n) => n > 0, () => false);

/** Sessão valendo = o painel respondeu a uma chamada autenticada e a tela de senha saiu. Só um dos dois não basta. */
async function inside(page, seen, origin) {
  if (!seen.login?.ok && !(seen.me >= 200 && seen.me < 300)) return false;
  return new URL(page.url()).origin === origin && !/#\/sign-in/.test(page.url()) && !(await passwordShown(page));
}

/**
 * Abre o Sigma e devolve { ok, reused } quando a sessão está valendo, ou { ok: false, kind, text, next }.
 * `say(texto)`: avisos para a pessoa. A senha é digitada por ela, na janela.
 */
export async function enter(context, { origin, say = () => {}, loginMs = LOGIN_MS, formMs = FORM_MS }) {
  const page = context.pages()[0] || await context.newPage(); const { seen, change } = watch(page, origin);
  const report = async () => ({ document: seen.document?.status ?? null, block: seen.document?.block?.kind || null, cap: { element: await capOnPage(page), asked: seen.cap.asked, approved: seen.cap.approved, refused: seen.cap.refused?.reason || null, unreachable: seen.cap.unreachable }, login: seen.login?.status ?? null, loginFields: seen.fields, me: seen.me });
  const end = async (r) => ({ page, ...r, report: await report() });

  try { await page.goto(`${origin}/`, { waitUntil: "domcontentloaded", timeout: OPEN_MS }); }
  catch { if (page.isClosed()) return end(fail("fechada", "A janela foi fechada antes do login.")); if (!seen.document) return end(fail("sem_conexao", "Não consegui abrir o endereço do Sigma.")); }

  const started = Date.now(); let asked = false; const told = new Set(); let answered = null; let refusal = null;
  // Cada aviso sai uma vez; uma recusa nova avisa de novo, mais abaixo.
  const tell = (key, text) => { if (!told.has(key)) { told.add(key); say(text); } };
  for (;;) {
    await Promise.all([...seen.pending]);
    if (page.isClosed()) return end(fail("fechada", "A janela foi fechada antes do login."));
    if (await inside(page, seen, origin)) return end({ ok: true, reused: !asked });
    const block = seen.document?.block;
    if (block && block.kind !== "cloudflare_desafio") return end(fail(block.kind, block.text));
    if (block) tell("cf", `${block.text} Se aparecer algo para resolver na janela, resolva por ela.`);
    else if (await passwordShown(page)) {
      if (new URL(page.url()).origin !== origin) return end(fail("outro_endereco", "O endereço levou para outro site antes do login."));
      asked = true; tell("login", "Entre no Sigma pela janela que abriu. A senha é digitada só lá.");
    }
    const cap = seen.cap.refused;
    if (cap?.automation) return end(fail("cap_automacao", `O CAP reconheceu o navegador automatizado e recusou (${cap.reason}).`));
    if (cap?.environment) return end(fail("cap_ambiente", `O CAP recusou este navegador (${cap.reason}).`));
    if (cap && cap !== refusal) { refusal = cap; say(`O CAP recusou a verificação (${cap.reason}).`); }
    if (seen.login && !seen.login.ok) {
      if (["limite", "bloqueio_no_login"].includes(seen.login.kind)) return end(fail(seen.login.kind, seen.login.text));
      if (seen.login !== answered) { answered = seen.login; say(seen.login.text); } // a pessoa pode corrigir na janela
    }
    const past = Date.now() - started;
    if (!asked && !block && past > formMs) return end(fail("sem_tela", "Este endereço não mostrou a tela de entrada do Sigma."));
    if (past > loginMs) {
      if (block) return end(fail(block.kind, block.text));
      if (cap || seen.cap.unreachable) return end(fail("cap_falhou", cap ? `O CAP não aprovou a verificação (${cap.reason}).` : "O navegador não conseguiu falar com o servidor do CAP."));
      if (seen.login && !seen.login.ok) return end(fail(seen.login.kind, seen.login.text));
      return end(fail("tempo", "O login não foi feito dentro do prazo."));
    }
    await change(500);
  }
}
