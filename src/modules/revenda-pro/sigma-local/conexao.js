/*
 * Conversa com o Revenda Pro. Sai daqui: o estado ("conectado", "login"...) e o resultado pedido. Não sai: senha, cookie ou token do Sigma.
 * A chave desta ligação fica num arquivo do usuário, neste computador, e só serve para isto.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { enter } from "./navegador.js";
import { guard } from "./mapa-tela.js";
import { createTest, readClients, readTests, renewClient } from "./operacoes.js";

const BASE = "/api/v1/revenda-pro/panels/navegador/programa"; const BEAT_MS = 4_000; const PART = 200;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/** "https://api.exemplo.com/CODIGO" → { server, code } */
export function parseInvite(text) {
  let u; try { u = new URL(text); } catch { throw new Error("Ligação inválida. Copie o comando inteiro do Revenda Pro."); }
  const code = u.pathname.split("/").filter(Boolean).pop() || "";
  if (!/^[A-Z0-9]{10}$/i.test(code) || (u.protocol !== "https:" && !LOCAL.test(u.hostname))) throw new Error("Ligação inválida. Copie o comando inteiro do Revenda Pro.");
  return { server: u.origin, code };
}
export async function talk(server, path, body, token = "") {
  let r; try { r = await fetch(`${server}${BASE}${path}`, { method: "POST", redirect: "error", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) }); }
  catch { throw Object.assign(new Error("Sem conexão com o Revenda Pro."), { status: 0 }); }
  const j = await r.json().catch(() => null); if (!r.ok) throw Object.assign(new Error(j?.message || `O Revenda Pro respondeu HTTP ${r.status}.`), { status: r.status }); return j;
}
/** Liga com o código, ou usa a ligação guardada. */
export async function link(file, origin, invite) {
  if (!invite) { try { return JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error("Este computador ainda não está ligado. Gere o comando no Revenda Pro, em Painéis → Sigma no navegador."); } }
  const { server, code } = parseInvite(invite); const { token } = await talk(server, "/parear", { code, origin, computer: hostname().slice(0, 80) || "Computador" });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(file, JSON.stringify({ server, token }), { mode: 0o600 }); return { server, token };
}

const DO = {
  clientes: ["Consultando os clientes...", (page, _gate, o) => readClients(page, o)],
  testes: ["Consultando os testes disponíveis...", (page, _gate, o) => readTests(page, o)],
  renovar: ["Renovando um cliente. Não mexa na janela do Sigma...", (page, gate, o) => renewClient(page, gate, o)],
  teste: ["Criando um teste. Não mexa na janela do Sigma...", (page, gate, o) => createTest(page, gate, o)],
};
/** Fica ligado até a janela fechar, a ligação ser desfeita ou `stop()`. */
export async function serve(context, { origin, server, token, file, say = () => {}, times = {}, stop = () => false, every = BEAT_MS }) {
  let state = "abrindo"; let text = ""; let off = null; let lost = false;
  const beat = async () => { try { const r = await talk(server, "/sinal", { state, ...(text ? { text: text.slice(0, 400) } : {}) }, token); if (lost) { lost = false; say("Conexão com o Revenda Pro voltou."); } return r.operation; }
    catch (e) { if (e.status === 401) { off = e.message; if (file) rmSync(file, { force: true }); } else if (!lost) { lost = true; say(`${e.message} Tentando de novo...`); } return null; } };
  /** Enquanto algo demora (login, leitura), continua dando sinal de vida. */
  const meanwhile = async (work) => { let done = false; const p = work.finally(() => { done = true; }); (async () => { while (!done && !off) { await beat(); for (let i = 0; i < every && !done; i += 200) await sleep(200); } })(); return p; };
  /** Queda de internet tenta de novo; recusa do servidor encerra o pedido como falha, nunca como sucesso. */
  const send = async (path, body) => { for (let n = 0; ; n += 1) { try { return await talk(server, path, body, token); } catch (e) { if ((e.status && e.status < 500) || n >= 5) throw e; await sleep(1500 * (n + 1)); } } };
  const answer = async (id, { ok, clients, total = null, reason, unsure, tests, renewed, trial }) => {
    try {
      if (!ok) return void await send(`/operacoes/${id}`, { ok, reason: String(reason).slice(0, 400), ...(unsure ? { unsure } : {}) });
      if (!clients) return void await send(`/operacoes/${id}`, { ok, ...(tests ? { tests } : renewed ? { renewed } : { trial }) });
      const count = Math.ceil(clients.length / PART); if (count > 200) throw new Error("A lista é grande demais para esta versão.");
      for (let n = 0; n < count; n += 1) await send(`/operacoes/${id}/partes`, { n, clients: clients.slice(n * PART, (n + 1) * PART) });
      await send(`/operacoes/${id}`, { ok, total, parts: count });
    } catch (e) { say(e.message); if (e.status !== 401) await talk(server, `/operacoes/${id}`, { ok: false, reason: `O resultado não chegou ao Revenda Pro: ${e.message}`.slice(0, 400), ...(renewed || trial || unsure ? { unsure: true } : {}) }, token).catch(() => {}); }
  };

  const gate = {}; let page = null; await guard(context, gate); // nada que grave sai desta janela, fora o pedido único que cada operação libera
  while (!off && !stop()) {
    if (!page) {
      state = "login"; text = "Faça o login na janela do Sigma.";
      const r = await meanwhile(enter(context, { origin, say, ...times }));
      if (!r.ok) { state = "parado"; text = `${r.text} ${r.next}`; await beat(); say(`${r.text}\nO que fazer: ${r.next}`); return { ok: false, kind: r.kind }; }
      page = r.page; state = "conectado"; text = ""; say("CONECTADO ao Sigma e ao Revenda Pro. Deixe esta janela aberta.");
    }
    if (page.isClosed()) { state = "parado"; text = "A janela do Sigma foi fechada."; await beat(); say(text); return { ok: false, kind: "fechada" }; }
    const op = await beat();
    if (op) {
      const [label, run] = DO[op.kind] || []; if (label) say(label);
      const r = run ? await meanwhile(run(page, gate, { ...times, ...op.params, origin })) : { ok: false, reason: "Este programa ainda não sabe fazer isso. Atualize o programa." };
      const { login, ...body } = r; await answer(op.id, body);
      say(r.ok && !r.clients ? "Pronto: conferido no Sigma." : r.ok ? `Pronto: ${r.clients.length}${r.total != null && r.total !== r.clients.length ? ` de ${r.total}` : ""} cliente(s).` : r.reason);
      if (login) page = null;
    }
    for (let i = 0; i < every && !stop() && !page?.isClosed(); i += 200) await sleep(200);
  }
  if (off) say(off);
  return { ok: !off, kind: off ? "desligado" : "fim" };
}
