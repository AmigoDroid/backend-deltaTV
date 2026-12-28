/*
 * Narração do vídeo: transforma o texto em fonemas (como se fala). A voz em si é gerada no aparelho da revenda; aqui só sai a pronúncia.
 *
 * O motor é o espeak-ng (licença GPL), o mesmo que ensinou as vozes a ler. Ele roda só neste servidor, em uma thread separada: se travar ou
 * falhar, a API continua. Nada é enviado para fora. Não copie esse pacote para o site: a licença é diferente da do painel.
 */
import { Worker } from "node:worker_threads";
import { AppError } from "../../shared/errors.js";

const PRAZO = 12_000, PARADO = 5 * 60_000, GUARDADOS = 400;
let fio = null, descanso = null, seq = 0; const espera = new Map(); const prontos = new Map();
function encerrar(w, erro) { if (fio !== w) return; fio = null; clearTimeout(descanso); for (const p of espera.values()) p.nao(erro || new Error("parou")); espera.clear(); w.terminate().catch(() => {}); }
export const pararFala = () => { if (fio) encerrar(fio); prontos.clear(); };
/** Vários textos de uma vez, no mesmo idioma: um resultado por texto. */
function espeak(voz, linhas) {
  if (!linhas.length) return Promise.resolve([]);
  if (!fio) { const w = new Worker(new URL("./banner-fala.worker.js", import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 128 } }); w.on("message", ({ id, saida, erro }) => { const p = espera.get(id); espera.delete(id); if (erro) p?.nao(new Error(erro)); else p?.sim(saida); }); w.on("error", (e) => encerrar(w, e)); w.on("exit", () => encerrar(w)); w.unref(); /* depois dos ouvintes, senão segura o servidor ao desligar */ fio = w; }
  const w = fio; clearTimeout(descanso); descanso = setTimeout(() => encerrar(w), PARADO); descanso.unref();
  return new Promise((sim, nao) => { const id = seq += 1; const t = setTimeout(() => encerrar(w, new Error("demorou demais")), PRAZO); espera.set(id, { sim: (v) => { clearTimeout(t); sim(v); }, nao: (e) => { clearTimeout(t); nao(e); } }); w.postMessage({ id, voz, linhas }); });
}

/* ---------- texto ---------- */
const ABREV = { dr: "doutor", dra: "doutora", sr: "senhor", sra: "senhora", srta: "senhorita", prof: "professor", profa: "professora", st: "saint", jr: "júnior", vs: "versus", cap: "capitão", gen: "general", sgt: "sargento", nº: "número", n: "número" };
const abreviado = new RegExp(`(^|[\\s(])(${Object.keys(ABREV).filter((k) => k !== "n").join("|")})\\.(?=\\s)`, "giu");
/** Deixa o texto do jeito que se lê em voz alta. */
export const arrumar = (s) => String(s || "").replace(/\bex-(?=[aeiouáéíóúh])/gi, "ez").replace(/\bex-/gi, "ês ").normalize("NFC").replace(/[\u200b-\u200f\ufeff]/g, "").replace(/\p{Extended_Pictographic}|\ufe0f/gu, " ").replace(/[“”„«»"*_#<>[\]{}|\\^~`]/g, " ").replace(/[‘’´]/g, "'")
  .replace(/\bIPTV\b/g, "i pê tevê").replace(/(\p{Ll})TV\b/gu, "$1 tevê").replace(/\bTVs\b/gi, "tevês").replace(/\bTV\b/gi, "tevê").replace(/\bEUA\b/g, "Estados Unidos").replace(/R\$\s*(\d+(?:[.,]\d+)?)/g, "$1 reais")
  .replace(abreviado, (_, a, k) => a + ABREV[k.toLowerCase()]).replace(/\bnº\s*/gi, "número ").replace(/\s*&\s*/g, " e ").replace(/\s*[–—]\s*|\s-\s|\s*\/\s*|\s*[:;]\s*|\s*[()]\s*/g, ", ").replace(/\.{2,}|…/g, ". ")
  .replace(/\p{Lu}{4,}/gu, (p) => (/[AEIOUÁÉÍÓÚÂÊÔÃÕ]/.test(p) ? p[0] + p.slice(1).toLocaleLowerCase("pt-BR") : p)).replace(/\s+/g, " ").replace(/\s+([,.!?])/g, "$1").replace(/,(\s*,)+/g, ",").replace(/([.!?])\s*,/g, "$1").replace(/^[\s,.!?]+/, "").trim();

/** Palavras que o português leria errado: nomes conhecidos e termos em inglês. */
const INGLES = new Set(`adam aaron alex amy andrew andy angela anna anne arthur ashley austin barry ben benjamin betty bill billy bob bobby brad brandon brian bruce bryan carl carol catherine charles charlie chelsea chris christian christopher claire clark cole connor craig dan daniel dave david dean dennis derek donald doug douglas drew dylan eddie edward elizabeth ellen emily emma eric ethan evan evelyn frank fred gary gene george gerald grace grant greg gwen hank harry harvey helen henry holmes hunter ian jack jackson jacob jake james jamie jane janet jason jay jean jeff jennifer jeremy jerry jesse jessica jim jimmy joan joe john johnny jon jordan josh joshua joyce judy julian justin karen kate katherine kathy keith kelly ken kevin kim kyle larry laura lauren lee leon leonard leslie lewis liam lisa logan louis louise lucas lucy luke lynn margaret mark martin mary mason matt matthew max megan michael michelle miguel mike miles molly morgan nancy natalie nathan neil nicholas nick nicole noah oliver olivia owen parker patrick paul peggy peter philip phoebe rachel ralph randy ray rebecca rick ricky robert robin roger ron rose ross roy russell ruth ryan sally sam samantha samuel sarah scott sean seth shane sharon shirley simon sophia spencer stacy stanley stella stephen steve steven stewart stuart sue susan sydney taylor ted teddy terry theodore theresa thomas tim timothy tina todd tom tommy tony tracy travis trevor tyler vince vincent wade walter wanda warren wayne wendy will william zach zoe batman superman spider hulk thor marvel disney netflix hollywood broadway manhattan brooklyn chicago boston seattle miami houston dallas detroit harlem texas nevada ohio alabama iowa maine utah denver oakland oxford cambridge liverpool manchester scotland yard house game games street night dead time world fire black blue red dark last lost star stars friends killer killers thriller serial western hacker hackers gamer online streaming reality rock punk rap jazz blues skate surf team dream love home road king queen prince knight knights soul mind life men man boys girls`.split(/\s+/));
// Nomes acima que também são de casa: continuam lidos em português.
for (const p of ["anna", "carol", "daniel", "gene", "jean", "jordan", "julian", "karen", "laura", "leon", "lucas", "martin", "max", "miguel", "olivia", "oliver", "samuel", "sophia", "stella", "tina", "will", "dan", "ana", "time", "online", "rap", "hacker", "hackers", "surf", "men", "hollywood"]) INGLES.delete(p);
const JEITO = /[wy]|ck|sh|th|ph|gh|ee|oo|ll|tt|nn|[bcdfgjkpqtv]$/i;
/** Palavra estrangeira no meio de um texto em português. */
export const estrangeira = (p, comecaFrase) => { const s = p.replace(/'s$/i, ""); if (!/^[A-Za-z']{2,}$/.test(s) || /^[A-Z]{2,}$/.test(s)) return false; const maiuscula = /^[A-Z]/.test(s); if (["show", "shows"].includes(s.toLowerCase())) return false; return INGLES.has(s.toLowerCase()) ? maiuscula || ["killer", "killers", "thriller", "serial", "western", "gamer", "streaming", "reality", "punk", "jazz", "blues", "skate"].includes(s.toLowerCase()) : maiuscula && !comecaFrase && JEITO.test(s); };

/** Inglês com sotaque brasileiro, só com os sons que as vozes conhecem: "Stranger Things" → "istrêinger tings". */
export function abrasileirar(ipa) {
  return ipa.split(" ").map((p) => {
    let s = p.replace(/ː|ʔ|ʲ|̩/g, "").replace(/ɾ/g, "t").replace(/ɹɹ/g, "ɹ").replace(/ɜɹ|ɜ|ɚ|əɹ/g, "er").replace(/ɑɹ/g, "ar").replace(/[ɔo]ɹ/g, "or").replace(/^([ˈˌ]?)ɹ/, "$1x").replace(/ɹ/g, "r").replace(/^([ˈˌ]?)h/, "$1x").replace(/h/g, "x");
    s = s.replace(/əl$/, "ʊ").replace(/θ/g, "t").replace(/ð/g, "d").replace(/æ/g, "ɛ").replace(/[ɑɒ]/g, "ɔ").replace(/ʌ/g, "a").replace(/[əɐ]/g, "a").replace(/ᵻ/g, "i").replace(/ɪ(?![ˈˌ]?[aeoɛɔ])/g, (m, i, t) => (/[aeoɔ]/.test(t[i - 1] || "") ? "ɪ" : "i")).replace(/ʊ/g, (m, i, t) => (/[aeoɛɔi]/.test(t[i - 1] || "") ? "ʊ" : "u")).replace(/[lɫ](?=$|[^ˈˌaeiouɛɔɪʊ])/g, "ʊ");
    s = s.replace(/^([ˈˌ]?)s(?=[ptkmnlʊ])/, (_, a) => `i${"s"}${a}`).replace(/z$/, "s").replace(/ʒ$/, "ʒy").replace(/tʃ$/, "tʃy"); if (/[aeiouɛɔɪʊrwjɐ]t$/.test(s) || /[kpfs]t$/.test(s)) s = s.replace(/t$/, "tʃy"); else if (/d$/.test(s)) s = s.replace(/d$/, "dʒy"); else if (/[pbkɡfv]$/.test(s)) s += "y"; return s;
  }).join(" ");
}

const COLA = "zuzu", COLADO = /z[ˈˌ]?uz[ˈˌ]?[uʊ]/; const ROMANO = /^(?=[IVX]{1,5}$)(X{0,2}(?:IX|IV|V?I{0,3}))$/;
/** Quebra o texto em pedaços sem pontuação; `ingles` = o texto inteiro é um nome em inglês. */
function preparar(texto, ingles) {
  const pedacos = []; const re = /([^,.!?]|[.,](?=\d))+([,.!?]*)/g; const limpo = arrumar(texto); let m, inicio = true;
  while ((m = re.exec(limpo))) {
    const fim = (m[2].match(/[!?]/) || m[2].match(/[.,]/) || [""])[0]; const corpo = m[0].slice(0, m[0].length - m[2].length).trim(); if (!/[\p{L}\d]/u.test(corpo)) continue;
    const fora = []; const palavras = corpo.split(" "); let i = 0; const saida = [];
    while (i < palavras.length) { const deFora = (p, k) => { const q = p.replace(/^'+|'+$/g, ""); return ingles ? /^[A-Za-z][A-Za-z'’-]*$/.test(q) && !(k && ROMANO.test(q)) : estrangeira(q, inicio && k === 0); }; if (deFora(palavras[i], i)) { const g = []; while (i < palavras.length && deFora(palavras[i], i)) { g.push(palavras[i].replace(/^'+|'+$/g, "")); i += 1; } fora.push(g.join(" ")); saida.push(COLA); } else { saida.push(palavras[i]); i += 1; } }
    pedacos.push({ linha: saida.join(" ").replace(/zuzu/gi, (x, k, t) => (fora.length ? x : "zu zu")), fora, fim: fim || "" }); inicio = fim !== ",";
  }
  return pedacos;
}

/** textos: [{ texto, ingles }] → um texto de fonemas para cada. */
export async function fonemas(textos) {
  const chave = (t) => `${t.ingles ? 1 : 0}${t.texto}`; const falta = textos.filter((t) => !prontos.has(chave(t))).map((t) => ({ t, p: preparar(t.texto, t.ingles) }));
  if (falta.length) {
    try {
      const pt = falta.flatMap((f) => f.p.map((x) => x.linha)), en = falta.flatMap((f) => f.p.flatMap((x) => x.fora)); const [A, B] = [await espeak("pt-br", pt), await espeak("en-us", en)]; let a = 0, b = 0;
      for (const { t, p } of falta) {
        let s = ""; for (const x of p) { let y = A[a]; a += 1; for (let i = 0; i < x.fora.length; i += 1) { y = y.replace(COLADO, abrasileirar(B[b])); b += 1; } s += `${s ? " " : ""}${y}${x.fim}`; }
        prontos.set(chave(t), s.normalize("NFD").replace(/\s+/g, " ").trim()); if (prontos.size > GUARDADOS) prontos.delete(prontos.keys().next().value);
      }
    } catch (e) { throw e instanceof AppError ? e : new AppError(503, "NARRATION_UNAVAILABLE", "A narração não respondeu agora. Tente de novo em instantes."); }
  }
  return textos.map((t) => prontos.get(chave(t)) || "");
}

/** Nome inteiro em inglês com a pronúncia original (as vozes do servidor sabem inglês). null quando há número ou outra parte em português no meio. */
export async function fonemasIngles(texto) {
  const p = preparar(texto, true); if (!p.length || p.some((x) => x.linha !== COLA)) return null; const L = await espeak("en-us", p.map((x) => x.fora[0])).catch(() => null); return L && p.map((x, i) => `${L[i]}${x.fim}`).join(" ");
}
