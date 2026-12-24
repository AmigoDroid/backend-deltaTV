/*
 * "Ativar canais na TV" (bot do WhatsApp): os aparelhos e o passo a passo de cada um, em linguagem de quem nunca fez isso.
 * O código do Downloader e a página de cada app vêm da Loja Delta TV.
 */
import { env } from "../../config/env.js";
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
  { id: "android", label: "Celular Android ou tablet", match: /celular|tablet|telefone|smartphone/ },
  { id: "computer", label: "Computador ou notebook", match: /computador|notebook|laptop|windows|linux|\bmac(book|os)\b|\bpc\b/ },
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

/** O cliente só recebe endereço da loja: o link de download direto é do servidor (API) e nunca vai na conversa. */
const pageOf = (a) => `${env.storeUrl}/app/${encodeURIComponent(a.slug)}`;
const STORE_HOST = () => new URL(env.storeUrl).host;
const storeApps = () => publicList().then((r) => r?.apps || [], () => []);
const pick = (apps, p) => { const list = apps.filter((a) => a.platform === p); return list.find((x) => x.featured) || list[0] || null; };

/** Código do Downloader do app de TV: o da loja e, na falta, o da lista de Aplicativos. */
async function codeFor(...platforms) {
  const apps = await storeApps();
  for (const p of platforms) { const a = pick(apps, p); if (a?.downloaderCode) return { code: a.downloaderCode, store: true }; }
  const files = await listDownloads({ page: 1, pageSize: 100 }).then((r) => r.data, () => []);
  const apks = files.filter((x) => x.kind !== "link" && x.downloaderCode && !/\b(roku|samsung|tizen|lg|webos|windows|linux)\b/i.test(`${x.name} ${x.downloadUrl}`));
  const isTv = (x) => /tv[\s_-]?box|android[\s_-]?tv|fire[\s_-]?tv|[-_ ]tv(?:[-_. ]|$)|\(tv\)/i.test(`${x.name} ${x.downloadUrl}`);
  return { code: (apks.find(isTv) || apks[0])?.downloaderCode || "", store: platforms.some((p) => pick(apps, p)) };
}

const downloader = (first, { code, store }) => [
  first,
  "Abra o *Downloader*. Se ele pedir permissão, toque em *Permitir*.",
  code ? `No campo do meio, digite *${code}* e toque em *Ir* (Go).` : store ? `No campo do meio, digite *${STORE_HOST()}* e toque em *Ir* (Go). Na loja, escolha o app da TV e toque em *Baixar*.` : "Peça ao atendente o código de instalação (digite *3* depois de voltar ao *menu*).",
  "Espere baixar e toque em *Instalar*. Se a TV bloquear, toque em *Configurações*, ligue a opção do *Downloader* e volte.",
  "Toque em *Abrir*. O app se chama *DeltaTV*.",
];
const MSX = (store) => [store, "Abra o app e entre em *Settings* › *Start Parameter* › *Setup*.", `Digite *${MSX_HOST}*`, "Ligue o *cadeado (HTTPS)* e confirme em *OK*.", "Volte ao início e abra *TV DELTA TV*."];

/** Passos de um aparelho, um por linha. */
export async function stepsFor(id) {
  if (id === "androidtv") return downloader("Na TV, abra a *Play Store* e instale o app grátis *Downloader* (ícone laranja).", await codeFor("androidtv", "firetv", "android"));
  if (id === "firetv") return downloader("No Fire TV, vá na *lupa*, procure por *Downloader* (ícone laranja) e instale.", await codeFor("firetv", "androidtv", "android"));
  if (id === "samsung") return MSX("Na TV, aperte o botão da *casinha*, abra *Apps*, procure por *Media Station X* e instale.");
  if (id === "lg") return MSX("Na TV, aperte o botão da *casinha*, abra a *LG Content Store* (Apps), procure por *Media Station X* e instale.");
  if (id === "roku") return ["Na TV, aperte o botão da *casinha* e abra *Buscar* (ou *Loja de Canais*).", "Procure por *DeltaTV* e abra o app oficial.", "Escolha *Adicionar canal* (ou *Instalar*) e depois *Abrir*."];
  const apps = await storeApps();
  const none = "Peça ao atendente o link do app (digite *menu* e depois *3*).";
  if (id === "android") {
    const a = pick(apps, "android");
    return [a ? `Neste celular, abra a nossa loja e toque em *Baixar*:\n${pageOf(a)}` : apps.length ? `Neste celular, abra a nossa loja, escolha o app *Android* e toque em *Baixar*:\n${env.storeUrl}` : none,
      "Abra o arquivo baixado. Se o celular pedir, permita *instalar apps desconhecidos*.", "Toque em *Instalar* e depois em *Abrir*."];
  }
  const pcs = [["windows", "Windows"], ["linux", "Linux"], ["macos", "Mac"]].map(([p, name]) => [name, pick(apps, p)]).filter(([, a]) => a);
  return [pcs.length ? `No computador ou notebook, abra a nossa loja e clique em *Baixar*:\n${pcs.map(([name, a]) => `*${name}:* ${pageOf(a)}`).join("\n")}` : apps.length ? `No computador ou notebook, abra a nossa loja e escolha o seu sistema:\n${env.storeUrl}` : none,
    "Abra o arquivo baixado e siga até o fim. Se o Windows avisar, clique em *Mais informações* › *Executar assim mesmo*.", "Abra o *Delta TV*."];
}
