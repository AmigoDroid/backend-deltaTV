import { z } from "zod";
import { contrastRatio } from "../white-label/appearance.presets.js";

/** Tema dos aplicativos. `null` numa cor, imagem ou nome = usa o padrão do DeltaTV. */
export const FILTERS = ["none", "pb", "sepia", "cor"];       // cor = tingida com a cor de destaque
export const GRADIENTS = ["none", "bottom", "left", "vignette"];
// Mesmas cores de fábrica do app: servem para conferir a leitura quando só algumas cores são trocadas.
export const DEFAULT_COLORS = Object.freeze({ accent: "#6B47E6", background: "#090B14", panel: "#101321", card: "#141830", text: "#FFFFFF" });
export const DEFAULT_EFFECTS = Object.freeze({ blur: 0, dim: 45, saturation: 100, filter: "none", gradient: "bottom" });
export const DEFAULT_CONFIG = Object.freeze({ appName: null, logo: null, background: null,
  colors: Object.freeze({ accent: null, background: null, panel: null, card: null, text: null, cursor: null }), effects: DEFAULT_EFFECTS });

export const FILE_RE = /^[a-f0-9]{24}\.(png|jpg|webp)$/;
const file = z.string().regex(FILE_RE, "Imagem inválida.").nullable();
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Cor inválida.").transform((v) => v.toUpperCase()).nullable();

/** Devolve a mensagem do problema de leitura, ou null. Os textos, ícones e sombras do app são feitos para fundo escuro. */
export function colorProblem(colors) {
  const c = Object.fromEntries(Object.entries(DEFAULT_COLORS).map(([k, v]) => [k, colors?.[k] || v]));
  const names = { background: "do fundo", panel: "do menu", card: "dos cartões" };
  for (const [k, label] of Object.entries(names)) {
    if (contrastRatio(c[k], "#FFFFFF") < 6) return { path: k, message: `Escolha uma cor mais escura para a cor ${label}: os ícones do app são claros.` };
    if (contrastRatio(c.text, c[k]) < 4.5) return { path: "text", message: `O texto fica difícil de ler sobre a cor ${label}. Escolha um texto mais claro.` };
  }
  // Cursor (contorno do item escolhido no controle remoto): sem cor própria, segue o destaque.
  if (colors?.cursor && (contrastRatio(colors.cursor, c.background) < 3 || contrastRatio(colors.cursor, c.card) < 2.5))
    return { path: "cursor", message: "O cursor quase não aparece sobre o fundo e os cartões. Escolha uma cor mais clara para ele." };
  if (contrastRatio(c.text, c.accent) < 2.5) return { path: "accent", message: "O texto dos botões fica difícil de ler sobre a cor de destaque. Escolha um tom mais escuro." };
  return null;
}

export const themeBody = z.object({
  appName: z.string().trim().max(24).nullable().transform((v) => v || null).refine((v) => !v || v.length >= 2, "O nome precisa ter pelo menos 2 letras."),
  logo: file,
  background: file,
  colors: z.object({ accent: hex, background: hex, panel: hex, card: hex, text: hex, cursor: hex.optional().default(null) }).strict(),
  effects: z.object({
    blur: z.number().int().min(0).max(100),
    dim: z.number().int().min(0).max(90),
    saturation: z.number().int().min(0).max(200),
    filter: z.enum(FILTERS),
    gradient: z.enum(GRADIENTS),
  }).strict(),
}).strict();
