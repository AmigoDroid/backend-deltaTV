import { Op } from "sequelize";
import { StoreApp, AppDownload } from "../../db/models/index.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { broadcastChange } from "../../realtime/socket.js";
import { slugify } from "../downloads/download.storage.js";
import * as storage from "./store.storage.js";

/**
 * Loja Delta TV. O Superadmin cadastra o app (ícone, capturas, nome, versão, sistema e o pacote) e publica;
 * o site loja.deltatv.com.br lê a lista pública, sem login. Publicado com "mostrar nos painéis", o app também vira
 * um item em app_downloads: é por ali que os painéis de Parceiros e Revendas já recebem o APK Android hoje.
 */
const label = (p) => storage.PLATFORMS[p]?.label || p;
const downloadUrlOf = (a) => (a.fileName ? storage.packageUrl(a) : a.externalUrl || null);

const base = (a) => ({
  id: a.id, slug: a.slug, name: a.name, platform: a.platform, platformLabel: label(a.platform), version: a.version ?? null,
  summary: a.summary ?? "", description: a.description ?? "", changelog: a.changelog ?? "", requirements: a.requirements ?? "",
  iconUrl: storage.imageUrl(a.icon), screenshots: (a.screenshots || []).map(storage.imageUrl),
  downloadUrl: downloadUrlOf(a), fileSize: a.fileSize != null ? Number(a.fileSize) : null, fileExt: a.fileExt ?? null, hosted: !!a.fileName,
  downloaderCode: a.downloaderCode ?? null, featured: a.featured, downloads: a.downloads,
  updatedAt: a.updatedAt, publishedAt: a.publishedAt ?? null,
});
const presentAdmin = (a) => ({ ...base(a), icon: a.icon ?? null, screenshotFiles: a.screenshots || [], fileName: a.fileName ?? null, externalUrl: a.externalUrl ?? null, published: a.published, showInPanels: a.showInPanels, sortOrder: a.sortOrder, downloadId: a.downloadId ?? null, createdAt: a.createdAt });
export const presentPublic = base;

/* ---------------------------------------------------------------- público (loja) */
const ORDER = [["featured", "DESC"], ["sortOrder", "ASC"], ["updatedAt", "DESC"]];
export async function publicList() {
  const rows = await StoreApp.findAll({ where: { published: true }, order: ORDER });
  return { apps: rows.map(presentPublic), platforms: Object.entries(storage.PLATFORMS).map(([id, p]) => ({ id, label: p.label })) };
}
export async function publicGet(slug) {
  const a = await StoreApp.findOne({ where: { slug, published: true } });
  if (!a) throw notFound("Aplicativo");
  return presentPublic(a);
}
/** Download: conta e entrega o pacote (retomada de download não conta de novo). App sem pacote na VPS vai para o link externo. */
export async function download(req, res, next) {
  const { id } = req.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return next();
  const a = await StoreApp.findOne({ where: { id, published: true } });
  if (!a) return next(new AppError(404, "NOT_FOUND", "Aplicativo não encontrado."));
  const range = req.headers.range;
  if (req.method === "GET" && (!range || /^bytes=0-/.test(range))) StoreApp.increment("downloads", { where: { id: a.id } }).catch(() => {});
  if (!a.fileName) {
    if (!a.externalUrl) return next(new AppError(404, "NOT_FOUND", "Arquivo não encontrado."));
    return res.redirect(302, a.externalUrl);
  }
  storage.sendPackage(res, next, a.fileName, `${slugify(`${a.name} ${a.version || ""}`, "app")}.${a.fileExt}`, a.fileExt);
}

/* ---------------------------------------------------------------- Superadmin */
export async function adminList() {
  const rows = await StoreApp.findAll({ order: [["published", "DESC"], ...ORDER] });
  return { apps: rows.map(presentAdmin), platforms: Object.entries(storage.PLATFORMS).map(([id, p]) => ({ id, label: p.label, ext: p.ext })) };
}

async function uniqueSlug(wanted, exceptId) {
  const root = slugify(wanted, "app").slice(0, 70);
  for (let n = 1; n < 200; n++) {
    const slug = n === 1 ? root : `${root}-${n}`;
    const taken = await StoreApp.findOne({ where: { slug, ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}) } });
    if (!taken) return slug;
  }
  throw new AppError(409, "SLUG_TAKEN", "Não foi possível gerar o endereço do app. Mude o nome.");
}

// Confere que os arquivos enviados existem e não pertencem a outro app.
async function checkImage(name, field) {
  if (name == null) return;
  if (!storage.IMAGE_EXT.includes(storage.extOf(name)) || !(await storage.statFile(name))) throw new AppError(400, "FILE_NOT_FOUND", `A imagem (${field}) não foi encontrada. Envie novamente.`);
}
async function checkPackage(name, platform, exceptId) {
  const st = await storage.statFile(name);
  const ext = storage.extOf(name);
  if (!st) throw new AppError(400, "FILE_NOT_FOUND", "O arquivo do app não foi encontrado. Envie novamente.");
  const allowed = storage.PLATFORMS[platform]?.ext || [];
  if (!allowed.includes(ext)) throw new AppError(400, "WRONG_PACKAGE", `Para ${label(platform)} envie: ${allowed.join(", ") || "apenas link"}.`);
  const taken = await StoreApp.findOne({ where: { fileName: name, ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}) } });
  if (taken) throw new AppError(409, "FILE_IN_USE", "Este arquivo já está em outro app.");
  return { fileName: name, fileSize: st.size, fileExt: ext };
}

/** Espelha o app nos painéis (app_downloads). Despublicado, sem link ou sem "mostrar nos painéis": some dos painéis. */
async function syncPanels(a) {
  const url = downloadUrlOf(a);
  const want = a.published && a.showInPanels && url;
  let item = a.downloadId ? await AppDownload.findByPk(a.downloadId) : null;
  if (!want) {
    if (item) await item.destroy();
    if (a.downloadId) await a.update({ downloadId: null });
  } else {
    const data = { kind: "app", name: `${a.name} · ${label(a.platform)}`.slice(0, 120), version: a.version ?? null, downloadUrl: url, downloaderCode: a.downloaderCode ?? null };
    if (item) await item.update(data); else { item = await AppDownload.create({ ...data, createdBy: a.createdBy ?? null }); await a.update({ downloadId: item.id }); }
  }
  broadcastChange({ topic: "downloads" });
}

function normalize(input, current) {
  const out = { ...input };
  for (const k of ["version", "summary", "description", "changelog", "requirements", "externalUrl", "downloaderCode"]) if (out[k] === "") out[k] = null;
  if (out.screenshots) out.screenshots = [...new Set(out.screenshots)].slice(0, 12);
  if (out.platform === "web" || (current?.platform === "web" && out.platform === undefined)) { if (out.packageFile) throw new AppError(400, "WRONG_PACKAGE", "Apps Web usam só link."); }
  return out;
}

export async function create(input, actor) {
  const { packageFile, ...rest } = normalize(input);
  await checkImage(rest.icon, "ícone");
  for (const s of rest.screenshots || []) await checkImage(s, "captura de tela");
  let data = { ...rest, slug: await uniqueSlug(rest.slug || `${rest.name} ${label(rest.platform)}`) };
  if (packageFile) data = { ...data, ...(await checkPackage(packageFile, rest.platform)) };
  if (data.published && !data.fileName && !data.externalUrl) throw new AppError(400, "NO_PACKAGE", "Envie o arquivo do app ou informe um link antes de publicar.");
  if (data.published) data.publishedAt = new Date();
  const a = await StoreApp.create({ ...data, createdBy: actor?.id ?? null });
  await syncPanels(a);
  await audit({ actor, action: "store_app.create", entityType: "store_app", entityId: a.id, metadata: { name: a.name, platform: a.platform, version: a.version, published: a.published } });
  sweep();
  return presentAdmin(a);
}

export async function update(id, input, actor) {
  const a = await StoreApp.findByPk(id);
  if (!a) throw notFound("Aplicativo");
  const { packageFile, ...rest } = normalize(input, a);
  const platform = rest.platform ?? a.platform;
  if (rest.icon !== undefined) await checkImage(rest.icon, "ícone");
  if (rest.screenshots) for (const s of rest.screenshots) if (!(a.screenshots || []).includes(s)) await checkImage(s, "captura de tela");
  const data = { ...rest };
  if (rest.slug !== undefined || rest.name !== undefined) data.slug = await uniqueSlug(rest.slug || a.slug, a.id);
  const remove = [];
  if (packageFile) { Object.assign(data, await checkPackage(packageFile, platform, a.id)); if (a.fileName && a.fileName !== packageFile) remove.push(a.fileName); }
  else if (packageFile === null && a.fileName) { remove.push(a.fileName); Object.assign(data, { fileName: null, fileSize: null, fileExt: null }); }
  else if (rest.platform && a.fileName && !(storage.PLATFORMS[platform]?.ext || []).includes(a.fileExt)) throw new AppError(400, "WRONG_PACKAGE", `O arquivo atual (.${a.fileExt}) não serve para ${label(platform)}. Envie outro.`);
  if (rest.icon !== undefined && a.icon && a.icon !== rest.icon) remove.push(a.icon);
  if (rest.screenshots) for (const s of a.screenshots || []) if (!rest.screenshots.includes(s)) remove.push(s);
  const willPublish = data.published ?? a.published;
  const fileAfter = data.fileName !== undefined ? data.fileName : a.fileName;
  const linkAfter = data.externalUrl !== undefined ? data.externalUrl : a.externalUrl;
  if (willPublish && !fileAfter && !linkAfter) throw new AppError(400, "NO_PACKAGE", "Envie o arquivo do app ou informe um link antes de publicar.");
  // nova versão publicada (ou publicação pela primeira vez): a data de publicação sobe para o topo de "novidades"
  if (willPublish && (!a.published || (data.version && data.version !== a.version) || data.fileName)) data.publishedAt = new Date();
  await a.update(data);
  for (const f of remove) await storage.removeFile(f);
  await syncPanels(a);
  await audit({ actor, action: "store_app.update", entityType: "store_app", entityId: a.id, metadata: { name: a.name, platform: a.platform, version: a.version, published: a.published } });
  return presentAdmin(a);
}

export async function destroy(id, actor) {
  const a = await StoreApp.findByPk(id);
  if (!a) throw notFound("Aplicativo");
  const files = [a.icon, a.fileName, ...(a.screenshots || [])].filter(Boolean);
  if (a.downloadId) await AppDownload.destroy({ where: { id: a.downloadId } });
  await a.destroy();
  for (const f of files) await storage.removeFile(f);
  broadcastChange({ topic: "downloads" });
  await audit({ actor, action: "store_app.delete", entityType: "store_app", entityId: id, metadata: { name: a.name, platform: a.platform } });
}

export async function upload(req, query, actor) {
  const r = await storage.saveUpload(req, query);
  await audit({ actor, action: "store_app.upload", entityType: "store_app", entityId: null, metadata: { type: query.type, filename: query.filename, size: r.size } });
  return { file: r.name, size: r.size, ext: r.ext, url: query.type === "package" ? null : storage.imageUrl(r.name) };
}

/** Descarta um envio ainda não salvo (o admin fechou o formulário). Nunca apaga arquivo em uso. */
export async function discard(name) {
  if (!storage.isStoreName(name)) return;
  const used = await StoreApp.findOne({ where: { [Op.or]: [{ icon: name }, { fileName: name }, { screenshots: { [Op.contains]: [name] } }] } });
  if (!used) await storage.removeFile(name);
}

function sweep() {
  StoreApp.findAll({ attributes: ["icon", "fileName", "screenshots"], raw: true })
    .then((rows) => storage.sweepOrphans(new Set(rows.flatMap((r) => [r.icon, r.fileName, ...(r.screenshots || [])]).filter(Boolean))))
    .catch(() => {});
}
