/* Instala as vozes naturais da narração neste servidor: npm run voz:instalar (uma vez só; baixa 129 MB e ocupa 145 MB em modelos/narracao). */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, rename, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ARQUIVOS, fechar, gerarVoz, instalada, pasta } from "../src/modules/revenda-pro/banner-voz.js";

const URL_MODELO = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2";
const SHA256 = "82fa96f91c4ef8abaae3a14a3f4153facf88bed821d1f7331cec2700f432c427"; const TAM = 128_774_318;
const sair = (m) => { console.error(`\n${m}`); process.exit(1); }; const dir = pasta(), pacote = join(dir, "pacote.tar.bz2");
let bz2; try { await import("sherpa-onnx-node"); bz2 = (await import("unbzip2-stream")).default; } catch (e) { sair(`Falta uma biblioteca (${e.code || e.message}). Rode "npm install" nesta pasta e tente de novo.`); }

if (instalada() && !process.argv.includes("--de-novo")) console.log("As vozes já estão instaladas. Vou só testar.");
else {
  await mkdir(dir, { recursive: true }); const d = await statfs(dir); if (d.bavail * d.bsize < 600e6) sair("Preciso de 600 MB livres no disco para instalar.");
  console.log(`Baixando para ${dir}`); const r = await fetch(process.env.NARRACAO_URL || URL_MODELO).catch((e) => sair(`Não consegui baixar: ${e.cause?.code || e.message}`)); if (!r.ok) sair(`Não consegui baixar (erro ${r.status}).`);
  const conta = createHash("sha256"); let n = 0, dito = -1; await pipeline(Readable.fromWeb(r.body), async function* (s) { for await (const b of s) { conta.update(b); n += b.length; const p = Math.floor((n / TAM) * 10); if (p !== dito) { dito = p; console.log(`  ${Math.min(100, p * 10)}%`); } yield b; } }, createWriteStream(pacote));
  if (conta.digest("hex") !== SHA256) { await rm(pacote, { force: true }); sair("O arquivo baixado não é o esperado. Nada foi instalado; tente de novo."); }
  console.log("Abrindo o pacote (cerca de 1 minuto)…"); await abrirTar(pacote, dir); await rm(pacote, { force: true }); if (!instalada()) sair("O pacote veio incompleto. Rode de novo com: npm run voz:instalar -- --de-novo");
}
const vivo = setInterval(() => {}, 1_000); // o processo da voz não segura o programa aberto sozinho
const t = Date.now(), som = await gerarVoz({ voz: "feminina", velocidade: 1, partes: [{ texto: `Teste de voz número ${t % 1000}. Assista agora na sua televisão.` }] }).catch((e) => sair(`Instalou, mas a voz não falou: ${e.message}`)); fechar(); clearInterval(vivo);
console.log(`\nPronto. Falou ${(som.length / 88200).toFixed(1)} s de áudio em ${((Date.now() - t) / 1000).toFixed(1)} s (a primeira vez inclui abrir o modelo).\nReinicie a API: pm2 restart DeltaTV-Server`);

/** O unbzip2-stream é um fluxo antigo e avisa que fechou antes de entregar tudo: aqui só o fim de verdade encerra. */
async function* ler(fluxo) {
  const fila = []; let fim = false, erro = null, acordar = () => {}; fluxo.on("data", (b) => { fila.push(b); if (fila.length > 64) fluxo.pause(); acordar(); }); fluxo.on("end", () => { fim = true; acordar(); }); fluxo.on("error", (e) => { erro = e; acordar(); });
  for (;;) { if (fila.length) { const b = fila.shift(); if (fila.length < 16) fluxo.resume(); yield b; } else if (erro) throw erro; else if (fim) return; else await new Promise((r) => { acordar = r; }); }
}
/** Lê o .tar.bz2 sem depender de programa do sistema e grava só os arquivos esperados, sem usar caminho vindo do pacote. */
async function abrirTar(arquivo, destino) {
  let sobra = Buffer.alloc(0), atual = null, falta = 0, pular = 0;
  for await (const pedaco of ler(createReadStream(arquivo).pipe(bz2()))) {
    sobra = sobra.length ? Buffer.concat([sobra, pedaco]) : pedaco;
    for (;;) {
      if (falta > 0) { const b = sobra.subarray(0, falta); if (!b.length) break; if (atual) await atual.f.write(b); falta -= b.length; sobra = sobra.subarray(b.length); if (falta) break; if (atual) { await atual.f.close(); await rename(atual.novo, atual.fim); atual = null; } continue; }
      if (pular > 0) { const n = Math.min(pular, sobra.length); if (!n) break; sobra = sobra.subarray(n); pular -= n; if (pular) break; continue; }
      if (sobra.length < 512) break; const c = sobra.subarray(0, 512); sobra = sobra.subarray(512); const texto = (i, n) => c.toString("utf8", i, i + n).replace(/\0.*$/s, ""); const nome = texto(0, 100).split("/").pop(), tam = Number.parseInt(texto(124, 12).trim() || "0", 8), tipo = texto(156, 1); if (!tam) continue;
      falta = tam; pular = (512 - (tam % 512)) % 512; if ((tipo === "0" || tipo === "") && (ARQUIVOS.includes(nome) || nome === "LICENSE")) { const fim = join(destino, nome === "LICENSE" ? "LICENCA-CODIGO.txt" : nome), novo = `${fim}.novo`; atual = { f: await open(novo, "w"), novo, fim }; }
    }
  }
}
