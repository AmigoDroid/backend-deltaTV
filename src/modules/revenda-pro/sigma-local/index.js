#!/usr/bin/env node
/*
 * Sigma no navegador do administrador (rode no SEU computador, não na VPS):
 *
 *   node src/modules/revenda-pro/sigma-local/index.js https://seu-sigma           entra e mostra o diagnóstico
 *   node src/modules/revenda-pro/sigma-local/index.js https://seu-sigma --mapa    entra e anota as telas que você abrir
 *   node src/modules/revenda-pro/sigma-local/index.js https://seu-sigma --conectar https://api/CODIGO   liga ao Revenda Pro (só na 1ª vez)
 *   node src/modules/revenda-pro/sigma-local/index.js https://seu-sigma --conectar                      nas próximas vezes
 *   node src/modules/revenda-pro/sigma-local/index.js https://seu-sigma --ensaio USUARIO   ensaia renovar e criar teste, sem enviar nada
 *   … --edge   usa o Microsoft Edge       … --esquecer   apaga a sessão guardada neste computador
 *
 * Gera um sigma-mapa-*.json sem senha, sessão ou endereço do painel. Nada é enviado: o arquivo fica na pasta em que você rodou.
 */
import { rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { link, serve } from "./conexao.js";
import { guard, mapReads, mapScreens, scrubMap } from "./mapa-tela.js";
import { createTest, readClients, readTests, renewClient } from "./operacoes.js";
import { enter, openBrowser, originOf, profileOf } from "./navegador.js";

const STEPS = `Agora abra, na janela do Sigma, e espere 3 segundos em cada uma:
  1. a lista de clientes, até aparecerem os clientes
  2. role até o fim da lista e, se houver, passe para a página 2
  3. o botão "Mudar para Tabela" (depois pode voltar)
  4. o menu de um cliente (os três pontinhos)
  5. nesse menu: editar, renovar e trocar pacote, SEM confirmar
  6. "Adicionar" cliente, escolhendo servidor e pacote, SEM salvar
Se apertar um botão de salvar, o pedido é barrado e o Sigma pode mostrar erro: é o esperado.
Quando terminar, aperte Enter aqui.`;

export async function run({ address, map = false, rehearse = "", forget = false, connect, stop, browser = {}, say = console.log, finished, folder = process.cwd() }) {
  const origin = originOf(address); const profile = browser.profile || profileOf(origin);
  const file = `${profile}.json`; const linked = connect === undefined ? null : await link(file, origin, connect);
  if (forget) { rmSync(profile, { recursive: true, force: true }); rmSync(file, { force: true }); say("Sessão apagada deste computador."); return { ok: true }; }
  say("Abrindo o navegador...");
  const context = await openBrowser({ origin, ...browser, profile });
  try {
    if (linked) return await serve(context, { origin, ...linked, file, say, stop, times: browser.times, ...(browser.every ? { every: browser.every } : {}) });
    const { page, ...r } = await enter(context, { origin, say, ...(browser.times || {}) });
    const out = { versao: 1, tipo: map ? "telas" : rehearse ? "ensaio" : "diagnostico", gerado: new Date().toISOString(), resultado: r };
    if (r.ok) say(r.reused ? "CONECTADO: a sessão guardada neste computador ainda vale." : "CONECTADO: login feito e sessão aberta.");
    else say(`NÃO ENTROU: ${r.text}\nO que fazer: ${r.next}`);
    if (r.ok && rehearse) {
      const gate = {}; const o = { ...(browser.times || {}), origin, rehearse: true }; await guard(context, gate); // nada é enviado: o guard barra até o pedido certo
      const tell = (what, x) => { say(x.ok ? `${what}: OK. Cheguei ao último botão e o pedido estava certo. Nada foi enviado.` : `${what}: parou. ${x.reason}`); return x.ok ? { ok: true } : { ok: false, motivo: x.reason.split(rehearse).join("<usuário>") }; };
      say("Ensaiando a renovação..."); const renew = tell("Renovar", await renewClient(page, gate, { ...o, username: rehearse }));
      say("Ensaiando o teste rápido..."); const list = await readTests(page, o); const trial = tell("Criar teste", list.ok ? await createTest(page, gate, { ...o, packageId: list.tests[0].id }) : list);
      out.ensaio = { renovar: renew, testes: list.ok ? list.tests.length : 0, teste: trial };
    }
    if (r.ok && map) {
      const reads = mapReads(context); const stopped = await guard(context); say("Testando a leitura da lista de clientes...");
      const c = await readClients(page, { origin, ...(browser.times || {}) }); out.clientes = c.ok ? { ok: true, lidos: c.clients.length, total: c.total } : { ok: false, motivo: c.reason }; // só os números
      say(c.ok ? `Lista de clientes: li ${c.clients.length} de ${c.total ?? "total não informado"}.` : `Lista de clientes: não deu certo. ${c.reason}`); say(STEPS); let done = false; const wait = finished ? finished(page) : enterKey(); wait.then(() => { done = true; });
      out.telas = await mapScreens(page, { origin, until: () => done, say, ...(browser.every ? { every: browser.every } : {}) }); out.barrados = stopped; out.consultas = [...reads.values()];
    }
    const saved = resolve(folder, `sigma-mapa-${out.tipo}-${out.gerado.slice(0, 19).replace(/\D/g, "")}.json`);
    writeFileSync(saved, JSON.stringify({ ...scrubMap({ ...out, gerado: "" }, [origin, new URL(origin).host]), gerado: out.gerado }, null, 1), { mode: 0o600 }); say(`Relatório: ${saved}`);
    return { ...r, file: saved, screens: out.telas, stopped: out.barrados, rehearsal: out.ensaio };
  } finally { await context.close().catch(() => {}); }
}
const enterKey = () => new Promise((ok) => { const rl = createInterface({ input: process.stdin }); rl.once("line", () => { rl.close(); ok(); }); rl.once("close", ok); });

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2); const address = args.find((a) => !a.startsWith("--")); const at = args.indexOf("--conectar"); const invite = at < 0 ? undefined : args.slice(at + 1).find((a) => !a.startsWith("--")) || "";
  const rh = args.indexOf("--ensaio"); const rehearse = rh < 0 ? "" : args[rh + 1] || "";
  if (rh >= 0 && (!rehearse || rehearse.startsWith("--"))) { console.log("Informe o usuário de um cliente seu. Ex.: --ensaio joao123"); process.exit(1); }
  if (!address || args.indexOf(address) === rh + 1) { console.log("Informe o endereço. Ex.: node src/modules/revenda-pro/sigma-local/index.js https://seu-sigma --mapa"); process.exit(1); }
  run({ address, map: args.includes("--mapa"), rehearse, forget: args.includes("--esquecer"), connect: invite, browser: args.includes("--edge") ? { channel: "msedge" } : {} })
    .then((r) => process.exit(r.ok ? 0 : 2), (e) => { console.error(e.message); process.exit(1); });
}
