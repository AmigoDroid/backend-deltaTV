/* Processo da voz natural: recebe { voz, velocidade, falas } e devolve PCM de 16 bits. Fica fora da API para um travamento aqui não derrubar nada. */
import { createRequire } from "node:module";
import { join } from "node:path";

// A API fechou: este processo não pode ficar sobrando, nem se ela fechar enquanto o modelo abre.
process.on("disconnect", () => process.exit(0)); setInterval(() => { if (!process.connected) process.exit(0); }, 5_000);

const [, , dir, fios] = process.argv; const sherpa = createRequire(import.meta.url)("sherpa-onnx-node"); const a = (n) => join(dir, n);
const motor = new sherpa.OfflineTts({ model: { supertonic: { durationPredictor: a("duration_predictor.int8.onnx"), textEncoder: a("text_encoder.int8.onnx"), vectorEstimator: a("vector_estimator.int8.onnx"), vocoder: a("vocoder.int8.onnx"), ttsJson: a("tts.json"), unicodeIndexer: a("unicode_indexer.bin"), voiceStyle: a("voice.bin") }, numThreads: Number(fios) || 1, provider: "cpu", debug: 0 }, maxNumSentences: 1 });

process.on("message", ({ voz, velocidade, falas }) => {
  try {
    const pausa = Math.round(motor.sampleRate * 0.16), L = falas.map((f) => motor.generate({ text: f.texto, enableExternalBuffer: false, generationConfig: new sherpa.GenerationConfig({ sid: voz, numSteps: 8, speed: velocidade, extra: { lang: f.idioma } }) }).samples);
    const som = new Int16Array(L.reduce((s, x) => s + x.length, 0) + pausa * (L.length - 1)); let i = 0; for (const x of L) { for (let k = 0; k < x.length; k += 1) som[i + k] = Math.max(-1, Math.min(1, x[k])) * 32767; i += x.length + pausa; }
    process.send({ som: new Uint8Array(som.buffer) });
  } catch (e) { process.send({ erro: String(e?.message || e).slice(0, 300) }); }
});
