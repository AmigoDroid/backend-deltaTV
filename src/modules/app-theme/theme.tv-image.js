import { promises as fsp } from "node:fs";
import path from "node:path";
import { sequelize } from "../../db/models/index.js";
import { AppError } from "../../shared/errors.js";

/**
 * Fundo pronto para a TV: JPG de 1280 × 720 com desfoque, saturação e filtro já aplicados. O Roku não trata imagem dentro
 * do app, então quem prepara é o servidor. Nome: <original>.tv-<desfoque>-<saturação>-<filtro>.jpg. Feito no primeiro
 * pedido e guardado ao lado da original. O escurecimento, o degradê e a tinta continuam sendo feitos na tela.
 */
const READY_RE = /^([a-f0-9]{24}\.(?:png|jpg|webp))\.tv-(\d{1,3})-(\d{1,3})-(none|pb|sepia|cor)\.jpg(?:\.part)?$/;
export const baseOf = (name) => READY_RE.exec(String(name))?.[1] || null;

// Opcional: sem a biblioteca instalada (npm install) o servidor funciona igual e o app usa a imagem original.
let sharp = null;
try {
  sharp = (await import("sharp")).default;
  sharp.concurrency(1);
  sharp.cache(false);
} catch { console.warn("[app-theme] biblioteca de imagem ausente: rode npm install para o fundo pronto do Roku"); }

export const readyName = (name, fx) => (sharp && name ? `${name}.tv-${fx.blur}-${fx.saturation}-${fx.filter}.jpg` : null);

/** Mesmas contas de cor dos outros aplicativos, numa matriz só. */
function matrix(saturation, filter) {
  const s = filter === "pb" || filter === "cor" ? 0 : saturation / 100;
  const lum = [0.213, 0.715, 0.072];
  const sat = [0, 1, 2].map((r) => lum.map((l, c) => l * (1 - s) + (r === c ? s : 0)));
  if (filter !== "sepia") return s === 1 ? null : sat;
  const sepia = [[0.393, 0.769, 0.189], [0.349, 0.686, 0.168], [0.272, 0.534, 0.131]];
  return sepia.map((row) => [0, 1, 2].map((c) => row.reduce((sum, v, k) => sum + v * sat[k][c], 0)));
}

export async function prepare(input, { blur, saturation, filter }) {
  const radius = blur * 0.4, half = radius >= 2; // com desfoque, metade do tamanho dá o mesmo resultado
  let img = sharp(input, { limitInputPixels: 2560 * 2560, failOn: "none" }).rotate()
    .resize(half ? 640 : 1280, half ? 360 : 720, { fit: "cover" }).flatten({ background: "#000000" }).toColourspace("srgb").removeAlpha();
  if (radius >= 0.4) img = img.blur(half ? radius / 2 : radius);
  const m = matrix(saturation, filter);
  if (m) img = img.recomb(m);
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true });
  // JPG comum (não progressivo): é o que todo Roku abre.
  return sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } })
    .resize(1280, 720).jpeg({ quality: 86, progressive: false }).toBuffer();
}

/** Só prepara o que um tema usa de verdade: o endereço é público e não pode servir para gastar o processador. */
async function inUse(base, blur, saturation, filter) {
  const [row] = await sequelize.query(`SELECT 1 AS ok FROM app_themes WHERE enabled AND config->>'background' = :base
      AND COALESCE(config->'effects'->>'blur', '0') = :blur AND COALESCE(config->'effects'->>'saturation', '100') = :saturation
      AND COALESCE(config->'effects'->>'filter', 'none') = :filter LIMIT 1`, { replacements: { base, blur, saturation, filter }, type: "SELECT" });
  return !!row;
}

const working = new Map();
async function make(dir, name) {
  const [, base, blur, saturation, filter] = READY_RE.exec(name);
  if (!(await inUse(base, blur, saturation, filter))) return false;
  const bytes = await prepare(path.join(dir, base), { blur: Math.min(100, +blur), saturation: Math.min(200, +saturation), filter });
  const file = path.join(dir, name);
  await fsp.writeFile(`${file}.part`, bytes, { mode: 0o640 });
  await fsp.rename(`${file}.part`, file);
  return true;
}

export async function serveReady(dir, name, res, next) {
  const missing = () => next(new AppError(404, "NOT_FOUND", "Arquivo não encontrado."));
  try {
    if (name.endsWith(".part")) return missing();
    const there = await fsp.access(path.join(dir, name)).then(() => true, () => false);
    if (!there) {
      if (!sharp) return missing();
      if (!working.has(name)) working.set(name, make(dir, name).finally(() => working.delete(name)));
      if (!(await working.get(name))) return missing();
    }
  } catch (e) { console.warn("[app-theme] fundo da TV:", e.message); return missing(); }
  res.set({ "Content-Type": "image/jpeg", "X-Content-Type-Options": "nosniff", "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=31536000, immutable" });
  res.sendFile(name, { root: dir, dotfiles: "deny" }, (err) => { if (err && !res.headersSent) { res.removeHeader("Cache-Control"); missing(); } });
}

/** Junto com a original vão todas as versões prontas dela. */
export async function removeReady(dir, base) {
  const names = await fsp.readdir(dir).catch(() => []);
  for (const n of names) if (baseOf(n) === base) await fsp.unlink(path.join(dir, n)).catch(() => {});
}
