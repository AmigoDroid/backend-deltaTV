#!/usr/bin/env node
/*
 * Sigma no navegador do administrador (rode no SEU computador, não na VPS):
 *
 *   node src/modules/revenda-pro/sigma-local/index.js https://seu-sigma           entra e mostra o diagnóstico
 *   node src/modules/revenda-pro/sigma-local/index.js https://seu-sigma --mapa    entra e anota as telas que você abrir
 *   … --edge   usa o Microsoft Edge       … --esquecer   apaga a sessão guardada neste computador
 *
 * Gera um sigma-mapa-*.json sem senha, sessão ou endereço do painel. Nada é enviado: o arquivo fica na pasta em que você rodou.
 */
import { rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { guard, mapScreens, scrubMap } from "./mapa-tela.js";
import { enter, openBrowser, originOf, profileOf } from "./navegador.js";

const STEPS = `Agora abra, na janela do Sigma, cada tela abaixo e espere 2 segundos em cada uma:
  1. lista de clientes          4. janela de renovar
  2. editar um cliente          5. novo cliente
  3. trocar o pacote            6. novo teste
Nada é gravado: durante o mapa, este programa barra tudo que mudaria o painel.
Quando terminar, aperte Enter aqui.`;

export async function run({ address, map = false, forget = false, browser = {}, say = console.log, finished, folder = process.cwd() }) {
  const origin = originOf(address); const profile = browser.profile || profileOf(origin);
  if (forget) { rmSync(profile, { recursive: true, force: true }); say("Sessão apagada deste computador."); return { ok: true }; }
  say("Abrindo o navegador...");
  const context = await openBrowser({ origin, ...browser, profile });
  try {
    const { page, ...r } = await enter(context, { origin, say, ...(browser.times || {}) });
    const out = { versao: 1, tipo: map ? "telas" : "diagnostico", gerado: new Date().toISOString(), resultado: r };
    if (r.ok) say(r.reused ? "CONECTADO: a sessão guardada neste computador ainda vale." : "CONECTADO: login feito e sessão aberta.");
    else say(`NÃO ENTROU: ${r.text}\nO que fazer: ${r.next}`);
    if (r.ok && map) {
      const stopped = await guard(context); say(STEPS); let done = false; const wait = finished ? finished(page) : enterKey(); wait.then(() => { done = true; });
      out.telas = await mapScreens(page, { origin, until: () => done, say, ...(browser.every ? { every: browser.every } : {}) }); out.barrados = stopped;
    }
    const file = resolve(folder, `sigma-mapa-${out.tipo}-${out.gerado.slice(0, 19).replace(/\D/g, "")}.json`);
    writeFileSync(file, JSON.stringify({ ...scrubMap({ ...out, gerado: "" }, [origin, new URL(origin).host]), gerado: out.gerado }, null, 1), { mode: 0o600 }); say(`Relatório: ${file}`);
    return { ...r, file, screens: out.telas, stopped: out.barrados };
  } finally { await context.close().catch(() => {}); }
}
const enterKey = () => new Promise((ok) => { const rl = createInterface({ input: process.stdin }); rl.once("line", () => { rl.close(); ok(); }); rl.once("close", ok); });

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2); const address = args.find((a) => !a.startsWith("--"));
  if (!address) { console.log("Informe o endereço. Ex.: node src/modules/revenda-pro/sigma-local/index.js https://seu-sigma --mapa"); process.exit(1); }
  run({ address, map: args.includes("--mapa"), forget: args.includes("--esquecer"), browser: args.includes("--edge") ? { channel: "msedge" } : {} })
    .then((r) => process.exit(r.ok ? 0 : 2), (e) => { console.error(e.message); process.exit(1); });
}
