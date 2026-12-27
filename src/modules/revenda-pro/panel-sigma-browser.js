/*
 * Entrada no Sigma pela própria tela de login, num Chromium do servidor. Usado só pelo panel-sigma-login.js, que depois segue pela API
 * com a sessão que o painel devolveu.
 *
 * Ritmo da entrada: 300 ms entre uma tecla e outra e, com usuário e senha preenchidos, 5 segundos antes de apertar o botão.
 *
 * O navegador não se disfarça e não mexe em captcha: se a tela pedir uma verificação para a pessoa resolver, paramos com PANEL_CAPTCHA.
 *
 * O endereço é digitado pela revenda, então o Chromium é tratado como código de fora: sai só pelo proxy abaixo (nunca para a rede
 * interna), não recebe as variáveis do servidor, começa sem cookies e é fechado no fim de cada entrada.
 */
import { randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { env } from "../../config/env.js";
import { AppError } from "../../shared/errors.js";
import { isPrivateAddress, parseHttpUrl, safeLookup } from "../../shared/ssrf.js";
import { sleep } from "./panel-renew.util.js";
import { blockedAt } from "./sigma-local/estado.js";

export const KEY_DELAY_MS = 300; // entre um caractere e o próximo
export const CLICK_DELAY_MS = 5_000; // depois de preencher, antes de apertar o botão
const pause = (ms) => sleep(process.env.NODE_ENV === "test" ? Math.ceil(ms / 100) : ms); // nos testes, 100 vezes mais rápido
const OPEN_MS = 30_000; const FORM_MS = 20_000; const ANSWER_MS = 30_000;
const CAPTCHA_WAIT_MS = Math.min(Math.max(Number(process.env.PANEL_CAPTCHA_WAIT_MS || 120_000), 15_000), 300_000);
const HUMAN_CAPTCHA = process.env.PANEL_CAPTCHA_INTERACTIVE === "true";
const MAX_OPEN = 2; // navegadores ao mesmo tempo: cada um usa uns 200 MB

export const captchaError = () => new AppError(422, "PANEL_CAPTCHA", "Este Sigma pede uma verificação de captcha para entrar, então não dá para ligar só com usuário e senha.");
const strange = (why) => new AppError(422, "PANEL_INCOMPATIBLE", `${why} Confira se o endereço é o mesmo que você usa para entrar.`);

/* ---------- saída do navegador ---------- */
/** Proxy local que só conecta em endereço público, conferido na hora da conexão. A senha impede outro programa da máquina de usá-lo. */
export async function openProxy() {
  const password = randomBytes(24).toString("hex"); const pass = `Basic ${Buffer.from(`dtv:${password}`).toString("base64")}`;
  const sockets = new Set(); const keep = (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); s.on("error", () => s.destroy()); return s; };
  const bad = (host) => !env.allowPrivateSources && net.isIP(host) && isPrivateAddress(host); // com IP direto o Node não chama o lookup
  const ASK = { "proxy-authenticate": 'Basic realm="dtv"', "content-length": "0" };
  const server = http.createServer((req, res) => {
    if (req.headers["proxy-authorization"] !== pass) { res.writeHead(407, ASK).end(); return; }
    let u; try { u = parseHttpUrl(req.url); } catch { res.writeHead(400).end(); return; }
    if (u.protocol !== "http:" || bad(u.hostname.replace(/^\[|\]$/g, ""))) { res.writeHead(403).end(); return; }
    const headers = { ...req.headers }; delete headers["proxy-authorization"]; delete headers["proxy-connection"];
    const out = http.request(u, { method: req.method, headers, lookup: safeLookup, timeout: OPEN_MS }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); r.on("error", () => res.destroy()); });
    out.on("timeout", () => out.destroy(new Error("timeout")));
    out.on("error", () => { if (res.headersSent) res.destroy(); else res.writeHead(502).end(); });
    res.on("close", () => out.destroy());
    req.pipe(out);
  });
  server.on("connection", keep);
  server.on("connect", (req, client, head) => {
    if (req.headers["proxy-authorization"] !== pass) { client.end(`HTTP/1.1 407 Proxy Authentication Required\r\n${Object.entries(ASK).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`); return; }
    const [, name, port] = /^\[?([^\]]+?)\]?:(\d+)$/.exec(req.url) || [];
    if (!name || bad(name)) { client.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n"); return; }
    let up; try { up = keep(net.connect({ host: name, port: Number(port), lookup: safeLookup })); } catch { client.destroy(); return; }
    up.once("connect", () => { client.write("HTTP/1.1 200 Connection Established\r\n\r\n"); if (head.length) up.write(head); up.pipe(client); client.pipe(up); });
    up.on("close", () => client.destroy()); client.on("close", () => up.destroy());
  });
  await new Promise((ok, no) => { server.once("error", no); server.listen(0, "127.0.0.1", ok); });
  return { server: `http://127.0.0.1:${server.address().port}`, username: "dtv", password, close: () => { server.close(); for (const s of sockets) s.destroy(); } };
}

/* ---------- navegador ---------- */
let open = 0; const line = [];
async function turn() { if (open >= MAX_OPEN) await new Promise((go) => line.push(go)); else open += 1; }
const next = () => { const go = line.shift(); if (go) go(); else open -= 1; }; // a vaga passa direto para quem espera

async function launch(proxy) {
  try {
    const { chromium } = await import("playwright-core");
    const own = Object.fromEntries(["PATH", "HOME", "LANG", "TMPDIR", "DISPLAY", "XAUTHORITY"].filter((k) => process.env[k]).map((k) => [k, process.env[k]])); // sem os segredos do .env
    return await chromium.launch({ headless: !HUMAN_CAPTCHA, executablePath: process.env.PANEL_CHROMIUM_PATH || undefined, chromiumSandbox: process.env.PANEL_CHROMIUM_SANDBOX !== "off", env: own, timeout: OPEN_MS,
      proxy: { server: proxy.server, username: proxy.username, password: proxy.password }, args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }); // quem encerra o processo é o server.js
  } catch (e) {
    console.error("[sigma] o Chromium não abriu. Veja “Sigma com usuário e senha” no REVENDA_PRO.md.", String(e?.message || "").slice(0, 400));
    throw new AppError(503, "PANEL_BROWSER", "O navegador do servidor DeltaTV não abriu, então não deu para entrar no Sigma. Avise o suporte do DeltaTV.");
  }
}

/* ---------- tela de login ---------- */
const WIDGET = 'cap-widget, .cf-turnstile, .g-recaptcha, .h-captcha, iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha"], iframe[src*="hcaptcha.com"]';
const wantsHuman = async (page) => /just a moment|um momento/i.test(await page.title().catch(() => "")) || await page.locator(WIDGET).count().catch(() => 0) > 0;
const capTokenReady = async (page) => page.locator('input[name="cap-token"], input[name="cap_token"], input[name="captchaToken"]').evaluateAll((els) => els.some((el) => Boolean(el.value && el.value.trim()))).catch(() => false);
async function waitForHumanCaptcha(page) {
  if (!HUMAN_CAPTCHA) throw captchaError();
  // O desafio é resolvido por uma pessoa na janela visível. Não extraímos, geramos,
  // alteramos nem enviamos tokens de CAPTCHA manualmente.
  try {
    await page.waitForFunction(() => {
      const widgets = [...document.querySelectorAll('cap-widget, .cf-turnstile, .g-recaptcha, .h-captcha, iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha"], iframe[src*="hcaptcha.com"]')];
      const visible = widgets.some((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      const waitingPage = /just a moment|um momento/i.test(document.title);
      const token = [...document.querySelectorAll('input[name="cap-token"], input[name="cap_token"], input[name="captchaToken"]')].some((el) => Boolean(el.value && el.value.trim()));
      return (!visible && !waitingPage) || token;
    }, { timeout: CAPTCHA_WAIT_MS });
  } catch {
    throw new AppError(422, "PANEL_CAPTCHA_TIMEOUT", "A verificação humana do Sigma não foi concluída dentro do prazo. Tente novamente.");
  }
}
async function firstOf(list) { for (const x of list) if (await x.count()) return x.first(); return null; }

async function type(field, text) {
  await field.click({ timeout: FORM_MS });
  const chars = [...text];
  for (const [i, ch] of chars.entries()) { if (i) await pause(KEY_DELAY_MS); await field.pressSequentially(ch); }
  if (await field.inputValue() !== text) throw strange("A tela de entrada deste painel não aceitou o que foi digitado.");
}

async function enter(page, { origin, username, password }) {
  let first = null;
  try { first = await page.goto(`${origin}/#/sign-in`, { waitUntil: "domcontentloaded", timeout: OPEN_MS }); }
  catch { throw new AppError(502, "TRIAL_UNREACHABLE", "Não foi possível conectar ao painel IPTV."); }
  // Barrado antes da tela de login: não é captcha nem senha. Diz o motivo na hora, em vez de esperar um formulário que não virá.
  const block = first && blockedAt(first.status(), first.headers());
  if (block) throw new AppError(block.kind === "fora_do_ar" ? 502 : 422, "PANEL_BLOCKED", `${block.text}${block.kind === "fora_do_ar" ? "" : " Aconteceu a partir do servidor DeltaTV; no seu computador pode abrir normalmente."}`);
  const secret = page.locator('input[type="password"]:visible').first();
  try { await secret.waitFor({ timeout: FORM_MS }); }
  catch { throw await wantsHuman(page) ? captchaError() : strange("Este endereço não mostrou a tela de entrada do Sigma."); }
  // A senha só é digitada no endereço que a revenda cadastrou.
  if (new URL(page.url()).origin !== origin) throw strange("Este endereço leva para outro site.");

  const inForm = page.locator("form").filter({ has: page.locator('input[type="password"]') }); const box = await inForm.count() ? inForm.first() : page.locator("body");
  const user = await firstOf([box.locator('input[name="username"]:visible'), box.locator('input[autocomplete="username"]:visible'), box.locator('input[type="text"]:visible, input[type="email"]:visible, input:not([type]):visible')]);
  const button = await firstOf([box.locator('button[type="submit"]:visible, input[type="submit"]:visible'), box.getByRole("button", { name: /entrar|acessar|login|log in|sign in|continuar/i })]);
  if (!user || !button) throw strange("Não achei o usuário ou o botão na tela de entrada deste painel.");

  await type(user, username);
  await pause(KEY_DELAY_MS);
  await type(secret, password);
  await pause(CLICK_DELAY_MS);

  if (await wantsHuman(page)) {
    if (!HUMAN_CAPTCHA) throw captchaError();
    await waitForHumanCaptcha(page);
  }

  const answer = page.waitForResponse((r) => { const u = new URL(r.url()); return r.request().method() === "POST" && u.origin === origin && /\/auth\/login\/?$/.test(u.pathname); }, { timeout: ANSWER_MS }).catch(() => null);
  if (new URL(page.url()).origin !== origin) throw strange("Este endereço leva para outro site.");
  const clicked = await button.click({ timeout: 10_000 }).then(() => true, () => false);
  const r = clicked ? await answer : null;
  if (!r) throw await wantsHuman(page) ? captchaError() : new AppError(502, "RENEW_PANEL_ANSWER", "O Sigma não respondeu ao botão de entrar. Tente de novo em alguns minutos.");
  return { status: r.status(), headers: await r.allHeaders(), text: await r.text().catch(() => "") };
}

/** Entra pela tela e devolve a resposta do painel ao login, no formato de request(): { status, headers, text }. */
export async function browserLogin({ url, username, password }) {
  await turn(); let proxy = null; let browser = null;
  try {
    proxy = await openProxy(); browser = await launch(proxy);
    const context = await browser.newContext({ locale: "pt-BR", timezoneId: "America/Fortaleza", acceptDownloads: false, serviceWorkers: "block" });
    const page = await context.newPage(); page.on("dialog", (d) => { d.dismiss().catch(() => {}); });
    if (HUMAN_CAPTCHA) console.info("[sigma] modo de CAPTCHA interativo ativo: resolva o desafio na janela Chromium deste servidor.");
    return await enter(page, { origin: new URL(url).origin, username, password });
  } catch (e) {
    if (e instanceof AppError) throw e;
    console.error("[sigma] a entrada pelo navegador falhou:", e?.name); // a mensagem do Playwright pode trazer o que foi digitado
    throw new AppError(502, "RENEW_PANEL_ANSWER", "A entrada no Sigma foi interrompida. Tente de novo em alguns minutos.");
  } finally { await browser?.close().catch(() => {}); proxy?.close(); next(); }
}
