/* Instala as vozes naturais da narração neste servidor: npm run voz:instalar (uma vez só; baixa uns 240 MB e ocupa uns 230 MB em modelos/narracao). */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pararFala } from "../src/modules/revenda-pro/banner-fala.js";
import { MODELO, MOTOR, TAXA, fechar, gerarVoz, instalada, pasta } from "../src/modules/revenda-pro/banner-voz.js";

const URL_MODELO = `https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/${MODELO}`; const TAM = 177_464_787, SHA256 = "c1610a859f3bdea01107e73e50100685af38fff88f5cd8e5c56df109ec880204", ORT = "1.31.1";
const sair = (m) => { console.error(`\n${m}`); process.exit(1); }; const dir = pasta(), deNovo = process.argv.includes("--de-novo");

await mkdir(dir, { recursive: true });
// Primeira versão das vozes (sotaque de Portugal): sai do disco, junto com o que ela já tinha falado
if (existsSync(join(dir, "vector_estimator.int8.onnx"))) { for (const a of ["duration_predictor.int8.onnx", "text_encoder.int8.onnx", "vector_estimator.int8.onnx", "vocoder.int8.onnx", "tts.json", "unicode_indexer.bin", "voice.bin", "LICENCA-CODIGO.txt", "prontas"]) await rm(join(dir, a), { recursive: true, force: true }); console.log("Tirei as vozes antigas, com sotaque de Portugal."); }
if (instalada() && !deNovo) console.log("As vozes já estão instaladas. Vou só testar.");
else {
  const d = await statfs(dir); if (d.bavail * d.bsize < 1e9) sair("Preciso de 1 GB livre no disco para instalar.");
  if (deNovo || !existsSync(join(dir, MODELO))) {
    console.log(`Baixando a voz para ${dir}`); const r = await fetch(process.env.NARRACAO_URL || URL_MODELO).catch((e) => sair(`Não consegui baixar: ${e.cause?.code || e.message}`)); if (!r.ok) sair(`Não consegui baixar (erro ${r.status}).`);
    const novo = join(dir, `${MODELO}.novo`), conta = createHash("sha256"); let n = 0, dito = -1; await pipeline(Readable.fromWeb(r.body), async function* (s) { for await (const b of s) { conta.update(b); n += b.length; const p = Math.floor((n / TAM) * 10); if (p !== dito) { dito = p; console.log(`  ${Math.min(100, p * 10)}%`); } yield b; } }, createWriteStream(novo)).catch((e) => sair(`O download parou no meio: ${e.message}. Tente de novo.`));
    if (conta.digest("hex") !== SHA256) { await rm(novo, { force: true }); sair("O arquivo baixado não é o esperado. Nada foi instalado; tente de novo."); } await rename(novo, join(dir, MODELO));
  }
  if (deNovo || !existsSync(join(dir, MOTOR, "package.json"))) {
    console.log("Instalando o programa que roda a voz…"); const casa = join(dir, "motor"); await mkdir(casa, { recursive: true }); await writeFile(join(casa, "package.json"), JSON.stringify({ name: "motor-da-voz", private: true, dependencies: { "onnxruntime-node": ORT } }));
    // Sem scripts de instalação: eles baixariam centenas de MB para placa de vídeo, que aqui não serve
    const r = spawnSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: casa, stdio: "inherit" }); if (r.status !== 0) sair("O npm não conseguiu instalar o onnxruntime-node. Confira a internet e rode de novo.");
    const bin = join(dir, MOTOR, "bin"); for (const v of await readdir(bin)) for (const so of await readdir(join(bin, v))) { if (so !== process.platform) await rm(join(bin, v, so), { recursive: true, force: true }); else for (const cpu of await readdir(join(bin, v, so))) if (cpu !== process.arch) await rm(join(bin, v, so, cpu), { recursive: true, force: true }); }
  }
}
const vivo = setInterval(() => {}, 1_000); // o processo da voz não segura o programa aberto sozinho
const t = Date.now(), som = await gerarVoz({ voz: "feminina", velocidade: 1, partes: [{ texto: `Teste de voz número ${t % 1000}. Assista agora na sua televisão.` }] }).catch((e) => sair(`Instalou, mas a voz não falou: ${e.message}`)); fechar(); pararFala(); clearInterval(vivo);
console.log(`\nPronto. Falou ${(som.length / 2 / TAXA).toFixed(1)} s de áudio em ${((Date.now() - t) / 1000).toFixed(1)} s (a primeira vez inclui abrir o modelo).\nReinicie a API: pm2 restart DeltaTV-Server`);
