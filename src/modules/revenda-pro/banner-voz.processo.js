/* Processo da voz natural: recebe { voz, velocidade, falas } (sons já prontos) e devolve PCM de 16 bits. Fica fora da API para um travamento aqui não derrubar nada. */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { SONS } from "./vozes/sons.js";

// A API fechou: este processo não pode ficar sobrando, nem se ela fechar enquanto o modelo abre.
process.on("disconnect", () => process.exit(0)); setInterval(() => { if (!process.connected) process.exit(0); }, 5_000);

const [, , modelo, motor, fios] = process.argv; const ort = createRequire(import.meta.url)(motor); const TAXA = 24_000, estilos = new Map();
const aberto = ort.InferenceSession.create(modelo, { intraOpNumThreads: Number(fios) || 1, interOpNumThreads: 1, logSeverityLevel: 3 }); aberto.catch(() => process.exit(1));
function estilo(voz, n) { if (!estilos.has(voz)) { const b = readFileSync(join(import.meta.dirname, "vozes", `${voz}.bin`)); estilos.set(voz, new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))); } const e = estilos.get(voz), i = Math.min(e.length / 256 - 1, Math.max(0, n - 1)); return e.slice(i * 256, i * 256 + 256); }
async function dizer(voz, fala, velocidade) {
  const ids = [...fala].map((c) => SONS[c]).filter((n) => n != null).slice(0, 509); const s = await aberto;
  const r = await s.run({ tokens: new ort.Tensor("int64", BigInt64Array.from([0, ...ids, 0], BigInt), [1, ids.length + 2]), style: new ort.Tensor("float32", estilo(voz, ids.length), [1, 256]), speed: new ort.Tensor("float32", Float32Array.of(velocidade), [1]) }); return r[s.outputNames[0]].data;
}
/** Tira o silêncio das pontas de cada parte; a pausa entre elas é nossa. */
function aparar(x) { let a = 0, b = x.length; while (a < b && Math.abs(x[a]) < 0.006) a += 1; while (b > a && Math.abs(x[b - 1]) < 0.006) b -= 1; return x.subarray(Math.max(0, a - 960), Math.min(x.length, b + 1920)); }

process.on("message", async ({ voz, velocidade, falas }) => {
  try {
    const pausa = Math.round(TAXA * 0.12), L = []; for (const f of falas) L.push(aparar(await dizer(voz, f, velocidade)));
    const som = new Int16Array(L.reduce((s, x) => s + x.length, 0) + pausa * (L.length - 1)); let i = 0; for (const x of L) { for (let k = 0; k < x.length; k += 1) som[i + k] = Math.max(-1, Math.min(1, x[k])) * 32767; i += x.length + pausa; }
    process.send({ som: new Uint8Array(som.buffer) });
  } catch (e) { process.send({ erro: String(e?.message || e).slice(0, 300) }); }
});
