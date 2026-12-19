import fs from "node:fs";
import { promises as fsp } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { Transform } from "node:stream";
import { fileURLToPath } from "node:url";
import { env } from "../../config/env.js";
import { AppError } from "../../shared/errors.js";
import { slugify } from "../downloads/download.storage.js";

/**
 * Arquivos da Loja na VPS: ícones, capturas de tela e pacotes (apk, deb, exe...).
 *  - Em disco: <24 hex aleatórios>.<ext> (nunca o nome enviado). Imagens têm o tipo conferido pelos primeiros bytes.
 *  - Imagens:  <PUBLIC_BASE_URL>/loja-arquivos/<arquivo>          (cache longo: o nome muda a cada envio)
 *  - Pacotes:  <PUBLIC_BASE_URL>/loja-dl/<id-do-app>/<nome>.<ext>  (conta o download; aceita retomada)
 *  - Configuração (opcional): STORE_DIR (padrão <backend>/storage/store), STORE_MAX_MB (padrão 1024), STORE_IMAGE_MAX_MB (padrão 8).
 */
const here = path.dirname(fileURLToPath(import.meta.url));
export const storeDir = path.resolve(process.env.STORE_DIR || path.join(here, "../../../storage/store"));
const mb = (name, def) => (Number.parseInt(process.env[name] ?? "", 10) || def) * 1024 * 1024;
export const maxPackage = mb("STORE_MAX_MB", 1024);
export const maxImage = mb("STORE_IMAGE_MAX_MB", 8);

export const IMAGE_EXT = ["png", "jpg", "webp"];
// Pacote aceito por sistema (o primeiro é o mais comum).
export const PLATFORMS = {
  android: { label: "Android", ext: ["apk"] },
  androidtv: { label: "Android TV", ext: ["apk"] },
  firetv: { label: "Fire TV", ext: ["apk"] },
  linux: { label: "Linux", ext: ["deb", "rpm", "appimage", "zip", "tar.gz"] },
  windows: { label: "Windows", ext: ["exe", "msi", "zip"] },
  macos: { label: "macOS", ext: ["dmg", "pkg", "zip"] },
  ios: { label: "iPhone e iPad", ext: ["ipa"] },
  tvos: { label: "Apple TV", ext: ["ipa"] },
  roku: { label: "Roku", ext: ["zip"] },
  webos: { label: "LG (webOS)", ext: ["ipk"] },
  tizen: { label: "Samsung (Tizen)", ext: ["wgt", "tpk"] },
  web: { label: "Web", ext: [] },
};
const ALL_PKG = [...new Set(Object.values(PLATFORMS).flatMap((p) => p.ext))];
const NAME_RE = /^[a-f0-9]{24}\.(png|jpg|webp|apk|deb|rpm|appimage|zip|tar\.gz|exe|msi|dmg|pkg|ipa|ipk|wgt|tpk)$/;
export const isStoreName = (n) => NAME_RE.test(String(n ?? ""));

export function extOf(filename) {
  const n = String(filename ?? "").toLowerCase();
  if (n.endsWith(".tar.gz")) return "tar.gz";
  const m = /\.([a-z0-9]{1,10})$/.exec(n);
  return m ? (m[1] === "jpeg" ? "jpg" : m[1]) : "";
}
export const imageUrl = (name) => (name ? `${env.publicBaseUrl}/loja-arquivos/${name}` : null);
export const packageUrl = (app) => `${env.publicBaseUrl}/loja-dl/${app.id}/${slugify(`${app.name} ${app.version || ""}`, "app")}.${app.fileExt}`;

export async function statFile(name) {
  if (!isStoreName(name)) return null;
  try { const st = await fsp.stat(path.join(storeDir, name)); return st.isFile() ? { size: st.size } : null; } catch { return null; }
}
export async function removeFile(name) {
  if (!isStoreName(name)) return;
  await fsp.unlink(path.join(storeDir, name)).catch(() => {});
}

// Assinatura dos primeiros bytes: imagem tem que ser imagem de verdade; APK/ZIP/IPA começam com "PK".
const MAGIC = {
  png: (b) => b.length >= 8 && b.readUInt32BE(0) === 0x89504e47,
  jpg: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  webp: (b) => b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP",
  apk: (b) => b.length >= 4 && b.readUInt32BE(0) === 0x504b0304,
  ipa: (b) => b.length >= 4 && b.readUInt32BE(0) === 0x504b0304,
  zip: (b) => b.length >= 4 && b.readUInt32BE(0) === 0x504b0304,
  deb: (b) => b.length >= 8 && b.toString("ascii", 0, 8) === "!<arch>\n",
  exe: (b) => b.length >= 2 && b[0] === 0x4d && b[1] === 0x5a,
};

/** Recebe o corpo cru da requisição direto para o disco (sem carregar na memória), conferindo tamanho e tipo. */
export async function saveUpload(req, { type, filename }) {
  const isImage = type !== "package";
  const ext = extOf(filename);
  if (isImage && !IMAGE_EXT.includes(ext)) throw new AppError(400, "INVALID_FILE", "Envie uma imagem PNG, JPG ou WEBP.");
  if (!isImage && !ALL_PKG.includes(ext)) throw new AppError(400, "INVALID_FILE", `Tipo de arquivo não aceito. Use: ${ALL_PKG.join(", ")}.`);
  const limit = isImage ? maxImage : maxPackage;
  const tooLarge = () => new AppError(413, "FILE_TOO_LARGE", `O arquivo passa do limite de ${Math.round(limit / 1048576)} MB.`);
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) throw tooLarge();
  await fsp.mkdir(storeDir, { recursive: true, mode: 0o750 });

  const name = `${crypto.randomBytes(12).toString("hex")}.${ext}`;
  const final = path.join(storeDir, name); const part = `${final}.part`;
  let size = 0; let head = Buffer.alloc(0); let checked = false;
  const check = MAGIC[ext];
  const guard = new Transform({
    transform(chunk, _e, cb) {
      size += chunk.length;
      if (size > limit) return cb(tooLarge());
      if (!checked) {
        head = Buffer.concat([head, chunk]);
        if (head.length >= 12) {
          checked = true;
          if (check && !check(head)) return cb(new AppError(400, "INVALID_FILE", isImage ? "O arquivo não é uma imagem válida." : `O arquivo não parece ser um .${ext} válido.`));
        }
      }
      return cb(null, chunk);
    },
  });
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(part, { flags: "wx", mode: 0o640 });
    let done = false;
    const fail = (err) => { if (done) return; done = true; req.unpipe(guard); guard.destroy(); out.destroy(); fsp.unlink(part).catch(() => {}); reject(err); };
    guard.on("error", fail); out.on("error", fail);
    req.on("close", () => { if (!req.complete) fail(new AppError(400, "UPLOAD_ABORTED", "O envio foi interrompido.")); });
    out.on("finish", () => { if (!done) { done = true; resolve(); } });
    req.pipe(guard).pipe(out);
  });
  if (size < 12 || (check && !checked)) { await fsp.unlink(part).catch(() => {}); throw new AppError(400, "INVALID_FILE", "O arquivo enviado está vazio ou inválido."); }
  await fsp.rename(part, final);
  return { name, size, ext };
}

/** Apaga envios que nunca foram salvos num app (mais de 24 h) e restos de envios interrompidos (mais de 1 h). */
export async function sweepOrphans(referenced) {
  let names; try { names = await fsp.readdir(storeDir); } catch { return; }
  const now = Date.now();
  for (const n of names) {
    const isPart = n.endsWith(".part");
    const base = isPart ? n.slice(0, -5) : n;
    if (!isStoreName(base) || (!isPart && referenced.has(n))) continue;
    try { const st = await fsp.stat(path.join(storeDir, n)); if (now - st.mtimeMs > (isPart ? 3_600_000 : 86_400_000)) await fsp.unlink(path.join(storeDir, n)); } catch { /* já sumiu */ }
  }
}

const TYPES = {
  png: "image/png", jpg: "image/jpeg", webp: "image/webp", apk: "application/vnd.android.package-archive",
  deb: "application/vnd.debian.binary-package", rpm: "application/x-rpm", appimage: "application/octet-stream", zip: "application/zip",
  "tar.gz": "application/gzip", exe: "application/vnd.microsoft.portable-executable", msi: "application/x-msi", dmg: "application/x-apple-diskimage",
  pkg: "application/octet-stream", ipa: "application/octet-stream", ipk: "application/octet-stream", wgt: "application/widget", tpk: "application/octet-stream",
};
/** Imagens: GET /loja-arquivos/<arquivo>. */
export function serveImage(req, res, next) {
  const { name } = req.params; const ext = extOf(name);
  if (!isStoreName(name) || !IMAGE_EXT.includes(ext)) return next();
  res.set({ "Content-Type": TYPES[ext], "X-Content-Type-Options": "nosniff", "Cache-Control": "public, max-age=31536000, immutable" });
  res.sendFile(name, { root: storeDir, dotfiles: "deny" }, (err) => { if (err && !res.headersSent) next(new AppError(404, "NOT_FOUND", "Arquivo não encontrado.")); });
}
/** Pacote: envia como anexo com o nome legível; aceita retomada (Range). */
export function sendPackage(res, next, name, downloadName, ext) {
  res.set({ "Content-Type": TYPES[ext] || "application/octet-stream", "Content-Disposition": `attachment; filename="${downloadName}"`, "X-Content-Type-Options": "nosniff", "Cache-Control": "public, max-age=600" });
  res.sendFile(name, { root: storeDir, dotfiles: "deny" }, (err) => { if (err && !res.headersSent) next(new AppError(404, "NOT_FOUND", "Arquivo não encontrado.")); });
}
