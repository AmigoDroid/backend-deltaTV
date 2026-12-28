/*
 * Vozes naturais da narração (Kokoro, português do Brasil), geradas neste servidor. É opcional: só liga depois de `npm run voz:instalar`.
 * Sem instalar, GET /banners/vozes devolve lista vazia e o site usa a voz que roda no aparelho.
 *
 * Proteções para a API não sentir: processo separado com prioridade baixa e sem as senhas do .env, uma fala por vez, fila curta,
 * só abre se houver memória livre, fecha sozinho depois de 3 minutos parado e guarda em disco o que já falou.
 */
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AppError } from "../../shared/errors.js";
import { fonemas, fonemasIngles } from "./banner-fala.js";

const AQUI = dirname(fileURLToPath(import.meta.url));
export const pasta = () => resolve(process.env.NARRACAO_DIR || join(AQUI, "../../../modelos/narracao"));
export const MODELO = "kokoro-v1.0.fp16.onnx"; export const MOTOR = join("motor", "node_modules", "onnxruntime-node");
export const TAXA = 24_000;
/** tom: abaixo de 1 deixa a voz mais grossa (o site toca mais devagar e aqui fala mais rápido, para dar no mesmo tempo). letras: quantas fala por segundo. */
const VOZES = [
  { id: "feminina", nome: "Feminina", desc: "Clara e simpática", arquivo: "dora", tom: 1, letras: 15 },
  { id: "masculina", nome: "Masculina", desc: "De locutor", arquivo: "alex", tom: 1, letras: 15 },
  { id: "cinema", nome: "Grave de cinema", desc: "Bem grossa, para trailer", arquivo: "alex", tom: 0.9, eco: true, letras: 14.7 },
];
export const IDS = VOZES.map((v) => v.id);

const PRAZO = 90_000, PARADO = 3 * 60_000, FILA = 24, MEMORIA_MB = 1000, GUARDAR = 300e6;
let motor = null, falhou = 0, fila = Promise.resolve(), esperando = 0, gravados = 0;
const andamento = new Map();
export const instalada = () => existsSync(join(pasta(), MODELO)) && existsSync(join(pasta(), MOTOR, "package.json"));
export const vozes = () => (Date.now() - falhou > 10 * 60_000 && instalada() ? VOZES.map(({ arquivo, ...v }) => v) : []);

function memoriaLivre() { try { return Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))[1]) / 1024; } catch { return os.freemem() / 1048576; } }
export function fechar(erro) { const m = motor; if (!m) return; motor = null; clearTimeout(m.descanso); m.pedido?.nao(erro || new Error("parou")); m.p.kill("SIGKILL"); }
function abrir() {
  if (motor) return motor;
  if (memoriaLivre() < MEMORIA_MB) throw new AppError(503, "VOICE_NO_MEMORY", "O servidor está sem memória livre para esta voz agora. Use uma das vozes do aparelho.");
  // Ambiente mínimo: o processo da voz não recebe senha de banco nem chave nenhuma.
  const p = fork(join(AQUI, "banner-voz.processo.js"), [join(pasta(), MODELO), join(pasta(), MOTOR), String(Math.min(2, os.cpus().length))], { env: { PATH: process.env.PATH || "" }, execArgv: [], serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"] });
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

/**
 * Da pronúncia do espeak para os sons do Kokoro, do jeito brasileiro. O "tʃ" e o "dʒ" ficam em dois sons de propósito: no som único ("ʧ")
 * o "tchi" de "noite" sai fraco e a voz parece de Portugal.
 */
export const paraVoz = (f) => f.normalize("NFC").replace(/r/g, "ɾ").replace(/æ/g, "ɐ").replace(/y/g, "ɪ").replace(/eɪŋ/g, "ẽ").replace(/oŋ/g, "õ").normalize("NFD");
/** Nome em inglês: a escrita do espeak trocada pela que o modelo aprendeu para o inglês. */
const DO_INGLES = [["ɜːɹ", "ɜɹ"], ["ɚ", "əɹ"], ["ɜː", "ɜɹ"], ["ː", ""], ["tʃ", "ʧ"], ["dʒ", "ʤ"], ["eɪ", "A"], ["aɪ", "I"], ["oʊ", "O"], ["aʊ", "W"], ["ɔɪ", "Y"], ["ɾ", "T"], ["ʔ", "t"], ["ɐ", "ə"], ["ᵻ", "ɪ"], ["r", "ɹ"], ["\u0329", ""], ["ʲ", ""]];
export const paraVozIngles = (f) => DO_INGLES.reduce((s, [a, b]) => s.replaceAll(a, b), f.normalize("NFD"));
async function sons(partes) { const pt = partes.filter((p) => !p.ingles || /\d/.test(p.texto)), lidos = pt.length ? await fonemas(pt.map(({ texto, ingles = false }) => ({ texto, ingles }))) : []; const out = []; for (const p of partes) { const i = pt.indexOf(p); if (i >= 0) { out.push(paraVoz(lidos[i])); continue; } const f = await fonemasIngles(p.texto); out.push(f ? paraVozIngles(f) : paraVoz((await fonemas([{ texto: p.texto, ingles: true }]))[0])); } return out; }
/** O modelo aceita até 510 sons por vez: texto maior é dito em partes, separadas nos pontos. */
function dividir(f, max = 480) { if (f.length <= max) return [f]; const out = []; for (const p of f.match(/[^.!?]+[.!?]*\s*/g) || [f]) { if (out.length && out.at(-1).length + p.length <= max) out[out.length - 1] += p; else out.push(p); } return out.flatMap((p) => (p.length <= max ? [p.trim()] : p.match(new RegExp(`.{1,${max}}(?=\\s|$)`, "gu")) || [p.slice(0, max)])).map((p) => p.trim()).filter(Boolean); }

async function limpar(dir) {
  const L = (await Promise.all((await readdir(dir)).map(async (n) => { const f = join(dir, n); const s = await stat(f).catch(() => null); return s && { f, t: s.mtimeMs, b: s.size }; }))).filter(Boolean).sort((a, b) => b.t - a.t);
  let soma = 0; for (const x of L) { soma += x.b; if (soma > GUARDAR) await rm(x.f, { force: true }); }
}
/** Som em PCM 16 bits, mono, 24 kHz. partes: [{ texto, ingles }], ditas em sequência. */
export async function gerarVoz({ voz, velocidade, partes }) {
  const v = VOZES.find((x) => x.id === voz); if (!v || !vozes().length) throw new AppError(404, "VOICE_NOT_INSTALLED", "Esta voz não está instalada no servidor. Use uma das vozes do aparelho.");
  const falas = (await sons(partes)).filter(Boolean).flatMap((f) => dividir(f)); if (!falas.length) throw new AppError(400, "EMPTY_TEXT", "Não há o que falar neste texto.");
  const dados = { voz: v.arquivo, velocidade: Math.round((velocidade / v.tom) * 1000) / 1000, falas }; const chave = createHash("sha256").update(JSON.stringify(["kokoro-1", dados])).digest("hex"); const dir = join(pasta(), "prontas"), arquivo = join(dir, `${chave}.pcm`);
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
