import { promises as fsp } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "../../config/env.js";
import { AppError } from "../../shared/errors.js";
import { FILE_RE } from "./theme.schema.js";
import { baseOf, removeReady, serveReady } from "./theme.tv-image.js";

/**
 * Imagens do tema em disco: <24 hex aleatórios>.<ext>. Públicas (os apps baixam sem login) e com cache longo,
 * porque uma imagem nova sempre tem outro nome. Pasta: APP_THEME_DIR (padrão <backend>/storage/app-themes).
 */
const here = path.dirname(fileURLToPath(import.meta.url));
export const themeDir = path.resolve(process.env.APP_THEME_DIR || path.join(here, "../../../storage/app-themes"));
export const MAX_BYTES = 2 * 1024 * 1024;
/** Lado mínimo e máximo, em pixels. O máximo protege a memória das TVs. */
export const LIMITS = Object.freeze({ logo: { min: 32, max: 1200 }, background: { min: 320, max: 2560 } });
const TYPES = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };
export const fileUrl = (name) => (name ? `${env.publicBaseUrl}/api/v1/app-theme/files/${name}` : null);

/** Tipo e tamanho lidos do próprio arquivo (nunca do nome ou do cabeçalho enviado). null = não é PNG, JPG ou WebP. */
export function imageInfo(b) {
  if (!Buffer.isBuffer(b) || b.length < 32) return null;
  if (b.readUInt32BE(0) === 0x89504e47 && b.toString("ascii", 12, 16) === "IHDR") return { ext: "png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") {
    const kind = b.toString("ascii", 12, 16);
    if (kind === "VP8X") return { ext: "webp", width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
    if (kind === "VP8L") { const n = b.readUInt32LE(21); return { ext: "webp", width: (n & 0x3fff) + 1, height: ((n >>> 14) & 0x3fff) + 1 }; }
    if (kind === "VP8 ") return { ext: "webp", width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    return null;
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let at = 2;
    while (at + 9 < b.length) {
      if (b[at] !== 0xff) return null;
      const marker = b[at + 1];
      if (marker === 0xff) { at += 1; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { ext: "jpg", height: b.readUInt16BE(at + 5), width: b.readUInt16BE(at + 7) };
      const len = b.readUInt16BE(at + 2);
      if (len < 2) return null;
      at += 2 + len;
    }
  }
  return null;
}

export async function storeImage(kind, bytes) {
  const info = imageInfo(bytes);
  if (!info) throw new AppError(422, "THEME_IMAGE", "Imagem inválida. Envie PNG, JPG ou WebP.");
  const { min, max } = LIMITS[kind];
  if (Math.max(info.width, info.height) < min) throw new AppError(422, "THEME_IMAGE", `Imagem pequena demais: use pelo menos ${min} pixels.`);
  if (Math.max(info.width, info.height) > max) throw new AppError(422, "THEME_IMAGE", `Imagem grande demais: use até ${max} pixels.`);
  await fsp.mkdir(themeDir, { recursive: true, mode: 0o750 });
  const name = `${crypto.randomBytes(12).toString("hex")}.${info.ext}`;
  const tmp = path.join(themeDir, `${name}.part`);
  await fsp.writeFile(tmp, bytes, { mode: 0o640 });
  await fsp.rename(tmp, path.join(themeDir, name));
  return { name, width: info.width, height: info.height, size: bytes.length };
}
export async function removeImage(name) {
  if (FILE_RE.test(String(name))) await fsp.unlink(path.join(themeDir, name)).catch(() => {});
  if (FILE_RE.test(String(name))) await removeReady(themeDir, name);
}

/** Apaga da pasta os arquivos com mais de um dia que não estão em `known` (e restos de envio interrompido). */
export async function removeLooseFiles(known) {
  let names, n = 0;
  try { names = await fsp.readdir(themeDir); } catch { return 0; }
  for (const name of names) {
    const base = baseOf(name); // imagem pronta para a TV: vive enquanto a original existir
    if (base ? known.has(base) && !name.endsWith(".part") : !FILE_RE.test(name.replace(/\.part$/, "")) || known.has(name)) continue;
    try {
      const file = path.join(themeDir, name);
      if (Date.now() - (await fsp.stat(file)).mtimeMs > 86_400_000) { await fsp.unlink(file); n += 1; }
    } catch { /* já sumiu */ }
  }
  return n;
}

export function serveThemeImage(req, res, next) {
  const { name } = req.params;
  if (baseOf(name)) return serveReady(themeDir, name, res, next);
  if (!FILE_RE.test(name)) return next(new AppError(404, "NOT_FOUND", "Arquivo não encontrado."));
  res.set({ "Content-Type": TYPES[name.split(".")[1]], "X-Content-Type-Options": "nosniff", "Access-Control-Allow-Origin": "*",
    "Cache-Control": "public, max-age=31536000, immutable" });
  res.sendFile(name, { root: themeDir, dotfiles: "deny" }, (err) => {
    if (err && !res.headersSent) { res.removeHeader("Cache-Control"); next(new AppError(404, "NOT_FOUND", "Arquivo não encontrado.")); }
  });
}
