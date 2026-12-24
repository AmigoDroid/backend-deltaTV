/*
 * "Ativar canais na TV" (bot do WhatsApp): os aparelhos e o passo a passo de cada um, em linguagem de quem nunca fez isso.
 * Código do Downloader, versão e link vêm do que está publicado (Loja Delta TV e, na falta dela, a lista de Aplicativos).
 */
import { listDownloads } from "../downloads/download.service.js";
import { publicList } from "../store/store.service.js";

export const MSX_HOST = "x.deltatv.com.br";
const plain = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();

export const SYSTEMS = [
  { id: "androidtv", label: "TV Box, Android TV ou Google TV", hint: "TCL, Philips, Sony, Multi, caixinha…", match: /\btv ?box\b|\bbox\b|android ?tv|google ?tv|chromecast|caixinha|mi ?(stick|box)|\btcl\b|philips|sony|multi(laser)?\b/ },
  { id: "firetv", label: "Fire TV Stick (Amazon)", match: /\bfire|amazon|alexa/ },
  { id: "samsung", label: "TV Samsung", match: /samsung|tizen/ },
  { id: "lg", label: "TV LG", match: /\blg\b|webos/ },
  { id: "roku", label: "TV Roku", hint: "TCL, Philco, AOC, Semp…", match: /roku|philco|\baoc\b|\bsemp\b/ },
  { id: "android", label: "Celular ou tablet Android", match: /celular|tablet|telefone/ },
  { id: "computer", label: "Computador", match: /computador|notebook|windows|linux|\bpc\b/ },
  { id: "unknown", label: "Não sei qual é a minha", match: /nao sei|sei nao|qual (e )?a minha/ },
];
const NUM = ["1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣"];
export const systemsText = () => SYSTEMS.map((s, i) => `${NUM[i]} ${s.label}${s.hint ? ` _(${s.hint})_` : ""}`).join("\n");

/** Número da lista ou o nome do aparelho. Marca que usa dois sistemas (ex.: TCL) só vale com "roku" escrito. */
export function systemOf(text) {
  const t = plain(text); const n = /^\d$/.test(t) ? Number(t) : 0;
  if (n) return SYSTEMS[n - 1] || null;
  if (/roku/.test(t)) return SYSTEMS.find((s) => s.id === "roku");
  if (/\btcl\b|\bsemp\b|philips|\baoc\b/.test(t) && !/android|google/.test(t)) return null; // pode ser Android ou Roku: melhor perguntar
  return SYSTEMS.find((s) => s.match.test(t)) || null;
}

const safe = (u) => { try { const x = new URL(String(u || "")); return /^https?:$/.test(x.protocol) ? x.href : ""; } catch { return ""; } };
/** App publicado para o sistema: { code, url } */
async function appFor(...platforms) {
  const [store, files] = await Promise.all([publicList().then((r) => r?.apps || [], () => []), listDownloads({ page: 1, pageSize: 100 }).then((r) => r.data, () => [])]);
  for (const p of platforms) {
    const list = store.filter((a) => a.platform === p); const a = list.find((x) => x.featured) || list[0];
    if (a && (a.downloaderCode || safe(a.downloadUrl))) return { code: a.downloaderCode || "", url: safe(a.downloadUrl) };
  }
  if (!platforms.some((p) => /android|fire/.test(p))) return { code: "", url: "" };
  const tv = platforms[0] !== "android";
  const apks = files.filter((x) => x.kind !== "link" && !/\b(roku|samsung|tizen|lg|webos|windows|linux)\b/i.test(`${x.name} ${x.downloadUrl}`) && (x.downloaderCode || /\.apk(\?|#|$)/i.test(x.downloadUrl || "")));
  const isTv = (x) => /tv[\s_-]?box|android[\s_-]?tv|fire[\s_-]?tv|[-_ ]tv(?:[-_. ]|$)|\(tv\)/i.test(`${x.name} ${x.downloadUrl}`);
  const a = apks.find((x) => isTv(x) === tv) || apks[0];
  return { code: a?.downloaderCode || "", url: safe(a?.downloadUrl) };
}

const downloader = (store, { code, url }) => [
  store,
  "Abra o *Downloader*. Se ele pedir permissão, toque em *Permitir*.",
  code ? `No campo do meio, digite *${code}* e toque em *Ir* (Go).` : url ? `No campo do meio, digite este endereço e toque em *Ir* (Go):\n${url}` : "Peça ao atendente o código de instalação (digite *3* depois de voltar ao *menu*).",
  "Espere baixar e toque em *Instalar*. Se a TV bloquear, toque em *Configurações*, ligue a opção do *Downloader* e volte.",
  "Toque em *Abrir*. O app se chama *DeltaTV*.",
];
const MSX = (store) => [store, "Abra o app e entre em *Settings* › *Start Parameter* › *Setup*.", `Digite *${MSX_HOST}*`, "Ligue o *cadeado (HTTPS)* e confirme em *OK*.", "Volte ao início e abra *TV DELTA TV*."];

/** Passos de um aparelho, um por linha. */
export async function stepsFor(id) {
  if (id === "androidtv") return downloader("Na TV, abra a *Play Store* e instale o app grátis *Downloader* (ícone laranja).", await appFor("androidtv", "firetv", "android"));
  if (id === "firetv") return downloader("No Fire TV, vá na *lupa*, procure por *Downloader* (ícone laranja) e instale.", await appFor("firetv", "androidtv", "android"));
  if (id === "samsung") return MSX("Na TV, aperte o botão da *casinha*, abra *Apps*, procure por *Media Station X* e instale.");
  if (id === "lg") return MSX("Na TV, aperte o botão da *casinha*, abra a *LG Content Store* (Apps), procure por *Media Station X* e instale.");
  if (id === "roku") return ["Na TV, aperte o botão da *casinha* e abra *Buscar* (ou *Loja de Canais*).", "Procure por *DeltaTV* e abra o app oficial.", "Escolha *Adicionar canal* (ou *Instalar*) e depois *Abrir*."];
  if (id === "android") { const a = await appFor("android"); return [a.url ? `Neste celular, toque para baixar: ${a.url}` : "Peça ao atendente o link do app.", "Abra o arquivo baixado. Se o celular pedir, permita *instalar apps desconhecidos*.", "Toque em *Instalar* e depois em *Abrir*."]; }
  const [win, linux] = await Promise.all([appFor("windows"), appFor("linux")]);
  return [[win.url && `*Windows:* ${win.url}`, linux.url && `*Linux:* ${linux.url}`].filter(Boolean).join("\n") || "Peça ao atendente o link do app.", "Baixe no computador, abra o arquivo e siga até o fim. Se o Windows avisar, clique em *Mais informações* › *Executar assim mesmo*.", "Abra o *Delta TV*."];
}
