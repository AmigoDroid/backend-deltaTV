/*
 * Vozes naturais da narração (Supertonic 3), geradas neste servidor. É opcional: só liga depois de `npm run voz:instalar`.
 * Sem instalar, GET /banners/vozes devolve lista vazia e o site usa a voz que roda no aparelho.
 *
 * Proteções para a API não sentir: processo separado com prioridade baixa e sem as senhas do .env, uma fala por vez, fila curta,
 * só abre se houver memória livre, fecha sozinho depois de 3 minutos parado e guarda em disco o que já falou.
 */
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AppError } from "../../shared/errors.js";
import { arrumar } from "./banner-fala.js";

const AQUI = dirname(fileURLToPath(import.meta.url));
export const pasta = () => resolve(process.env.NARRACAO_DIR || join(AQUI, "../../../modelos/narracao"));
export const ARQUIVOS = ["duration_predictor.int8.onnx", "text_encoder.int8.onnx", "vector_estimator.int8.onnx", "vocoder.int8.onnx", "tts.json", "unicode_indexer.bin", "voice.bin"];
export const TAXA = 44_100;
/** Escolhidas entre as dez do modelo pelas que mais variam o tom (as outras soam mais monótonas). n: número da voz no modelo. */
const VOZES = [
  { id: "feminina", nome: "Feminina", desc: "A mais expressiva", n: 2 },
  { id: "feminina-jovem", nome: "Feminina jovem", desc: "Mais aguda e leve", n: 1 },
  { id: "masculina", nome: "Masculina", desc: "Animada, de locutor", n: 5 },
  { id: "masculina-seria", nome: "Masculina séria", desc: "Mais calma", n: 8 },
  { id: "cinema", nome: "Grave de cinema", desc: "Bem grossa, para trailer", n: 9 },
];
export const IDS = VOZES.map((v) => v.id);

const PRAZO = 90_000, PARADO = 3 * 60_000, FILA = 24, MEMORIA_MB = 700, GUARDAR = 300e6;
let motor = null, falhou = 0, fila = Promise.resolve(), esperando = 0, gravados = 0;
const andamento = new Map();
const biblioteca = () => { try { createRequire(import.meta.url).resolve("sherpa-onnx-node"); return true; } catch { return false; } };
export const instalada = () => ARQUIVOS.every((a) => existsSync(join(pasta(), a))) && biblioteca();
export const vozes = () => (Date.now() - falhou > 10 * 60_000 && instalada() ? VOZES.map(({ id, nome, desc }) => ({ id, nome, desc })) : []);

function memoriaLivre() { try { return Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))[1]) / 1024; } catch { return os.freemem() / 1048576; } }
export function fechar(erro) { const m = motor; if (!m) return; motor = null; clearTimeout(m.descanso); m.pedido?.nao(erro || new Error("parou")); m.p.kill("SIGKILL"); }
function abrir() {
  if (motor) return motor;
  if (memoriaLivre() < MEMORIA_MB) throw new AppError(503, "VOICE_NO_MEMORY", "O servidor está sem memória livre para esta voz agora. Use uma das vozes do aparelho.");
  // Ambiente mínimo: o processo da voz não recebe senha de banco nem chave nenhuma.
  const p = fork(join(AQUI, "banner-voz.processo.js"), [pasta(), String(Math.max(1, Math.min(2, Math.floor(os.cpus().length / 2))))], { env: { PATH: process.env.PATH || "" }, execArgv: [], serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"] });
  try { os.setPriority(p.pid, 10); } catch { /* sem permissão: segue na prioridade normal */ }
  const m = { p, pedido: null, descanso: null }; motor = m;
  p.on("message", ({ som, erro }) => { const q = m.pedido; m.pedido = null; if (erro) q?.nao(new Error(erro)); else q?.sim(Buffer.from(som)); });
  const caiu = (e) => { if (motor === m) { falhou = Date.now(); fechar(e instanceof Error ? e : new Error("o processo da voz fechou")); } };
  p.on("error", caiu); p.on("exit", caiu); p.unref(); p.channel?.unref(); return m;
}
function falar(dados) {
  if (esperando >= FILA) throw new AppError(503, "VOICE_BUSY", "Muita gente gerando narração agora. Tente de novo em um minuto.");
  esperando += 1;
  const vez = fila.then(async () => {
    const m = abrir(); clearTimeout(m.descanso);
    try {
      return await new Promise((sim, nao) => { const t = setTimeout(() => { falhou = 0; fechar(new Error("demorou demais")); }, PRAZO); t.unref(); m.pedido = { sim: (v) => { clearTimeout(t); sim(v); }, nao: (e) => { clearTimeout(t); nao(e); } }; m.p.send(dados); });
    } finally { if (motor === m) { m.descanso = setTimeout(() => fechar(), PARADO); m.descanso.unref(); } }
  }).finally(() => { esperando -= 1; });
  fila = vez.catch(() => {}); return vez;
}

const LETRAS = { A: "á", B: "bê", C: "cê", D: "dê", E: "é", F: "efe", G: "gê", H: "agá", I: "i", J: "jota", K: "cá", L: "ele", M: "eme", N: "ene", O: "ó", P: "pê", Q: "quê", R: "erre", S: "esse", T: "tê", U: "u", V: "vê", W: "dábliu", X: "xis", Y: "ípsilon", Z: "zê" };
/** Esta voz lê texto comum; só o que ela costuma errar é escrito por extenso. */
export function paraVoz({ texto, ingles }) {
  // Nome em inglês é lido em inglês; com número no meio, em português ("Toy Story quatro").
  if (ingles && !/\d/.test(texto)) return { idioma: "en", texto: texto.replace(/\s*&\s*/g, " and ").replace(/[^\p{L}\p{N}\s'’.,:!?-]/gu, " ").replace(/\s+/g, " ").trim() };
  return { idioma: "pt", texto: arrumar(texto, { natural: true }).replace(/(\d),(\d)/g, "$1 vírgula $2").replace(/(^|\s)([A-Z])\.(?=\s)/g, (_, a, l) => a + LETRAS[l]) };
}

async function limpar(dir) {
  const L = (await Promise.all((await readdir(dir)).map(async (n) => { const f = join(dir, n); const s = await stat(f).catch(() => null); return s && { f, t: s.mtimeMs, b: s.size }; }))).filter(Boolean).sort((a, b) => b.t - a.t);
  let soma = 0; for (const x of L) { soma += x.b; if (soma > GUARDAR) await rm(x.f, { force: true }); }
}
/** Som em PCM 16 bits, mono, 44,1 kHz. partes: [{ texto, ingles }], ditas em sequência. */
export async function gerarVoz({ voz, velocidade, partes }) {
  const v = VOZES.find((x) => x.id === voz); if (!v || !vozes().length) throw new AppError(404, "VOICE_NOT_INSTALLED", "Esta voz não está instalada no servidor. Use uma das vozes do aparelho.");
  const falas = partes.map(paraVoz).filter((p) => /[\p{L}\p{N}]/u.test(p.texto)); if (!falas.length) throw new AppError(400, "EMPTY_TEXT", "Não há o que falar neste texto.");
  const dados = { voz: v.n, velocidade: Math.round(velocidade * 1.05 * 100) / 100, falas }; const chave = createHash("sha256").update(JSON.stringify(["1", dados])).digest("hex"); const dir = join(pasta(), "prontas"), arquivo = join(dir, `${chave}.pcm`);
  const pronto = await readFile(arquivo).catch(() => null); if (pronto) { utimes(arquivo, new Date(), new Date()).catch(() => {}); return pronto; }
  if (!andamento.has(chave)) andamento.set(chave, (async () => {
    try {
      const som = await falar(dados);
      try { await mkdir(dir, { recursive: true }); const novo = join(dir, `${randomUUID()}.novo`); await writeFile(novo, som); await rename(novo, arquivo); gravados += 1; if (gravados % 40 === 1) await limpar(dir); } catch { /* disco cheio: entrega assim mesmo */ }
      return som;
    } catch (e) { throw e instanceof AppError ? e : new AppError(503, "VOICE_UNAVAILABLE", "Esta voz não respondeu agora. Tente de novo ou use uma das vozes do aparelho."); }
  })().finally(() => andamento.delete(chave)));
  return andamento.get(chave);
}
