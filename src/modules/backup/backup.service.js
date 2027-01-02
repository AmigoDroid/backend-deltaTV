/*
 * Backup e restauração pelo painel do admin: senha guardada cifrada, um trabalho por vez, backup automático de madrugada e a lista de arquivos.
 * O trabalho pesado é do backup.core.js. Os arquivos ficam em BACKUP_DIR (padrão: ~/backups-deltatv), fora de qualquer pasta pública.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { env } from "../../config/env.js";
import { AdminUser, PlatformSetting } from "../../db/models/index.js";
import { sequelize } from "../../db/sequelize.js";
import { audit } from "../../shared/audit.js";
import { decryptSecret, encryptSecret, sha256, verifyPassword } from "../../shared/crypto.js";
import { AppError } from "../../shared/errors.js";
import { applyBackup, createBackup, discard, folderSizes, openBackup, randomId, sweepWork, wasSwapped, ENV_FILE, mergeEnv } from "./backup.core.js";
import { driveBackup, driveScript, testDrive } from "./backup.drive.js";
import { BackupError, EXT, headerOf } from "./backup.file.js";
import { mailBackup, mailFailure, mailTargets } from "./backup.mail.js";

const KEY = "superadmin.backup"; const BOOT = Date.now(); const TZ = "America/Fortaleza"; const AUTO_HOUR = 4;
export const backupDir = () => path.resolve(process.env.BACKUP_DIR || path.join(os.homedir(), "backups-deltatv"));
const KEEP = { auto: 7, manual: 5, enviado: 3, antes: 2 }; // por tipo; o mais antigo sai
const NAME = /^deltatv-\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d-(auto|manual|enviado|antes)\.dtvbackup$/;
const bad = (status, code, message) => new AppError(status, code, message);
const asApp = (e) => (e instanceof BackupError ? bad(422, e.code, e.message) : e);

/* ---------- estado em disco: sobrevive à troca do banco ---------- */
const stateFile = () => path.join(backupDir(), "estado.json");
const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile(), "utf8")); } catch { return {}; } };
function saveState(patch) { fs.mkdirSync(backupDir(), { recursive: true, mode: 0o700 }); const tmp = `${stateFile()}.novo`; fs.writeFileSync(tmp, JSON.stringify({ ...readState(), ...patch }), { mode: 0o600 }); fs.renameSync(tmp, stateFile()); }

/* ---------- configuração ---------- */
const readConfig = async () => (await PlatformSetting.findByPk(KEY))?.value || {};
const passwordOf = (c) => { try { return c.passwordEnc ? decryptSecret(c.passwordEnc) : ""; } catch { return ""; } };
const tries = new Map();
/** Senha da conta de quem está no painel: uma sessão esquecida aberta não restaura nem troca a senha do backup. */
export async function confirmAccount(actor, password) {
  const t = tries.get(actor.id) || { n: 0, at: 0 }; if (t.n >= 5 && Date.now() - t.at < 900_000) throw bad(429, "PASSWORD_LOCKED", "Muitas tentativas. Espere 15 minutos.");
  const u = await AdminUser.findByPk(actor.id); if (u?.status === "active" && await verifyPassword(password, u.passwordHash)) { tries.delete(actor.id); return; }
  tries.set(actor.id, { n: Date.now() - t.at < 900_000 ? t.n + 1 : 1, at: Date.now() }); throw bad(403, "PASSWORD_CONFIRMATION_REQUIRED", "A senha da sua conta está errada.");
}
export async function saveConfig({ password, auto, mail, accountPassword }, actor) {
  await confirmAccount(actor, accountPassword); const old = await readConfig();
  if (!password && !passwordOf(old)) throw bad(422, "BACKUP_PASSWORD_NEEDED", "Crie a senha do backup.");
  const value = { ...old, ...(password ? { passwordEnc: encryptSecret(password), passwordAt: new Date().toISOString() } : {}), ...(auto !== undefined ? { auto } : {}), ...(mail !== undefined ? { mail } : {}) };
  await PlatformSetting.upsert({ key: KEY, value });
  await audit({ actor, action: "backup.config", entityType: "backup", metadata: { changedPassword: !!password, auto: value.auto !== false, mail: value.mail !== false } });
  return overview();
}

/* ---------- lista ---------- */
const pathOf = (name) => { if (!NAME.test(String(name))) throw bad(404, "BACKUP_NOT_FOUND", "Backup não encontrado. Atualize a página."); return path.join(backupDir(), name); };
export async function listFiles() {
  const out = [];
  for (const name of await fsp.readdir(backupDir()).catch(() => [])) {
    if (!NAME.test(name)) continue;
    try { const file = path.join(backupDir(), name); const [{ size }, { header }] = await Promise.all([fsp.stat(file), headerOf(file)]); out.push({ name, kind: NAME.exec(name)[1], size, createdAt: header.createdAt, version: header.version || "", packages: !!header.packages }); } catch { /* arquivo estragado ou apagado agora */ }
  }
  return out.sort((a, b) => b.name.localeCompare(a.name));
}
async function prune(kind) {
  const names = (await fsp.readdir(backupDir()).catch(() => [])).filter((n) => NAME.exec(n)?.[1] === kind).sort();
  for (const n of names.slice(0, -KEEP[kind])) await fsp.rm(path.join(backupDir(), n), { force: true }).catch(() => {});
}
const newName = (kind) => `deltatv-${new Date().toLocaleString("sv-SE", { timeZone: TZ }).replace(/[: ]/g, "-")}-${kind}${EXT}`;
export async function removeFile(name, accountPassword, actor) {
  await confirmAccount(actor, accountPassword); await fsp.rm(pathOf(name)).catch(() => { throw bad(404, "BACKUP_NOT_FOUND", "Backup não encontrado. Atualize a página."); });
  await audit({ actor, action: "backup.delete", entityType: "backup", entityId: name });
}

/* ---------- um trabalho por vez ---------- */
let job = null; let opened = null; // `opened`: backup já conferido, esperando a confirmação
const view = (j) => j && { id: j.id, type: j.type, state: j.state, step: j.step, error: j.error, result: j.result, startedAt: j.startedAt, auto: j.auto, percent: j.percent, seconds: Math.round(((j.endedAt || Date.now()) - Date.parse(j.startedAt)) / 1000) };
export const currentJob = () => view(job);
function begin(type, work, auto = false) {
  if (job?.state === "running") throw bad(409, "BACKUP_BUSY", `O servidor está ocupado: ${job.step}. Espere terminar.`);
  const mine = { id: randomId(), type, auto, state: "running", step: "Preparando", percent: null, error: null, result: null, startedAt: new Date().toISOString() }; job = mine;
  mine.done = Promise.resolve().then(() => work((step, percent = null) => { mine.step = step; mine.percent = percent; })).then((result) => Object.assign(mine, { state: "done", endedAt: Date.now(), result: result ?? null }),
    (e) => { if (!(e instanceof BackupError) && !(e instanceof AppError)) console.error("[backup]", e.stack || e.message); Object.assign(mine, { state: "error", endedAt: Date.now(), error: e instanceof BackupError || e instanceof AppError ? e.message : "Algo inesperado falhou. Veja o log do backend." }); });
  return mine;
}
const keysNow = () => ({ ENCRYPTION_KEY: env.encryptionKey.toString("base64"), CODE_PEPPER: env.codePepper, JWT_SECRET: env.jwtSecret, WEBHOOK_SECRET: env.webhookSecret });
const make = async (kind, password, packages, onStep) => { const r = await createBackup({ databaseUrl: env.databaseUrl, dir: backupDir(), name: newName(kind), password, kind, keys: keysNow(), includePackages: packages, onStep }); if (kind === "auto" || kind === "manual") saveState({ last: { name: r.name, size: r.size, kind, packages: !!packages, createdAt: new Date().toISOString() } }); await prune(kind); return r; };

export async function startBackup({ packages = false }, actor) {
  const password = passwordOf(await readConfig()); if (!password) throw bad(422, "BACKUP_PASSWORD_NEEDED", "Crie a senha do backup primeiro.");
  let now = null; const j = begin("backup", async (step) => { const r = await make("manual", password, packages, step); await audit({ actor, action: "backup.create", entityType: "backup", entityId: r.name, metadata: { size: r.size, packages } }); now = await readConfig(); return r; });
  // Pronto o backup, a cópia já segue para o Drive. Servidor de teste não manda nada sozinho.
  j.done = j.done.then(() => { if (j.state === "done" && env.enableScheduler && OUT.drive.on(now)) beginSend("drive", now, j.result.name); }).catch((e) => console.warn("[backup]", e.message));
  return view(j);
}
const today = (now) => now.toLocaleString("sv-SE", { timeZone: TZ }).split(" ");
/* ---------- cópias fora da VPS: e-mail e Google Drive ---------- */
const driveOf = (c) => { try { return c.driveUrlEnc && c.driveKeyEnc ? { url: decryptSecret(c.driveUrlEnc), key: decryptSecret(c.driveKeyEnc) } : null; } catch { return null; } };
const OUT = {
  mail: { label: "e-mail", on: (c) => c.mail !== false && env.mail.configured, send: (_c, file, createdAt, onStep) => mailBackup(file, { createdAt, onStep }) },
  drive: { label: "Google Drive", on: (c) => !!driveOf(c), send: (c, file, _createdAt, onStep) => driveBackup(file, { ...driveOf(c), onStep }) },
};
async function sendOut(way, c, name, step) {
  const file = path.join(backupDir(), name); const { header } = await headerOf(file); const r = await OUT[way].send(c, file, header.createdAt, step);
  await audit({ actor: null, action: `backup.${way}`, entityType: "backup", entityId: name, metadata: { parts: r.parts } }); return { parts: r.parts, size: r.size, mode: r.mode };
}
const HISTORY = 30;
/** Envia e anota no histórico, dando certo ou não. `extra`: o controle de tentativas do automático. */
function beginSend(way, c, name, { auto = false, extra = () => ({}) } = {}) {
  const { size } = fs.statSync(path.join(backupDir(), name)); const j = begin(way, (step) => sendOut(way, c, name, step), auto);
  j.done = j.done.then(() => {
    const s = readState(); const ok = j.state === "done"; const at = new Date().toISOString();
    saveState({ [way]: { ...s[way], ...extra(ok), ok, at, sentAt: ok ? at : s[way]?.sentAt || null, error: j.error, ...(j.result?.mode ? { mode: j.result.mode } : {}) }, sends: [{ id: j.id, at, way, name, size, parts: j.result?.parts || null, seconds: view(j).seconds, auto, ok, error: j.error, ...(way === "drive" && ok ? { leaves: true } : {}) }, ...(s.sends || [])].slice(0, HISTORY) });
    if (j.error) console.warn(`[backup] envio por ${OUT[way].label} falhou: ${j.error}`); else dropSent(c);
  });
  return j;
}
/**
 * O Drive confirmou que o arquivo chegou com o tamanho certo: ele sai da VPS. O da madrugada espera o e-mail ir (ou desistir), que usa o mesmo arquivo.
 * Passa por todos os já enviados: se a VPS cair entre o envio e a limpeza, a próxima passada termina.
 */
function dropSent(c) {
  const s = readState(); const mailing = s.auto?.ok && c.auto !== false && OUT.mail.on(c) && !(s.mail?.day === s.auto.day && (s.mail.done || s.mail.tries >= 3)) ? s.auto.name : null;
  for (const x of s.sends || []) if (x.leaves && x.name !== mailing) fs.rmSync(path.join(backupDir(), x.name), { force: true });
}
/** Botão "Enviar": manda na hora e mostra se o envio funciona, sem esperar a madrugada. */
export async function startSend(name, way) {
  const file = pathOf(name); if (!fs.existsSync(file)) throw bad(404, "BACKUP_NOT_FOUND", "Backup não encontrado. Atualize a página."); const c = await readConfig();
  if (way === "drive" && !driveOf(c)) throw bad(422, "DRIVE_OFF", "Ligue o Google Drive primeiro.");
  return view(beginSend(way, c, name));
}
/** O código do script já com a chave deste servidor. A chave não muda, para o código colado continuar valendo. */
let coding = null; // dois pedidos juntos recebem a mesma chave
export const driveCode = () => (coding ||= makeCode().finally(() => { coding = null; }));
async function makeCode() {
  const c = await readConfig(); let key = ""; try { key = c.driveKeyEnc ? decryptSecret(c.driveKeyEnc) : ""; } catch { /* chave de outro servidor: cria outra */ }
  if (!key) { key = crypto.randomBytes(24).toString("hex"); await PlatformSetting.upsert({ key: KEY, value: { ...c, driveKeyEnc: encryptSecret(key), driveUrlEnc: undefined } }); }
  return { code: driveScript(key) };
}
/** Liga (com um teste de verdade antes de salvar) ou desliga. */
export async function saveDrive({ url, accountPassword }, actor) {
  await confirmAccount(actor, accountPassword); const c = await readConfig(); let mode; let link = null;
  if (url) {
    if (!c.driveKeyEnc) throw bad(422, "DRIVE_CODE", "Copie o código do script primeiro."); ({ mode, link } = await testDrive({ url, key: decryptSecret(c.driveKeyEnc) }).catch((e) => { throw asApp(e); }));
  }
  await PlatformSetting.upsert({ key: KEY, value: { ...c, driveUrlEnc: url ? encryptSecret(url) : undefined } }); saveState({ drive: url ? { ...readState().drive, error: null, day: null, mode } : null }); // dia zerado: o backup de hoje já vai no próximo ciclo
  await audit({ actor, action: url ? "backup.drive.on" : "backup.drive.off", entityType: "backup" }); return withLink(await overview(), link);
}
const withLink = (o, link) => ({ ...o, drive: { ...o.drive, link } });
/** Botão "Conferir": pergunta ao script se ainda falta alguma coisa, sem precisar enviar um backup. */
export async function checkDrive() {
  const d = driveOf(await readConfig()); if (!d) throw bad(422, "DRIVE_OFF", "Ligue o Google Drive primeiro.");
  const { mode, link } = await testDrive(d).catch((e) => { throw asApp(e); }); saveState({ drive: { ...readState().drive, mode } }); return withLink(await overview(), link);
}
/**
 * Chamado de tempos em tempos: um backup por dia, depois das 4h, e a cópia para o e-mail e o Drive. Se a VPS estava desligada na hora, faz quando voltar.
 * Cada coisa tem até 3 tentativas no dia: se só um envio falhar, só ele é tentado de novo.
 */
export async function autoTick(now = new Date()) {
  const c = await readConfig(); if (job?.state === "running") return null; dropSent(c); const password = passwordOf(c); if (!password || c.auto === false) return null;
  const [day, time] = today(now); if (Number(time.slice(0, 2)) < AUTO_HOUR) return null; let last = readState().auto || {}; let made = null;
  if (last.day !== day || (!last.ok && last.tries < 3)) {
    const count = last.day === day ? last.tries + 1 : 1; const j = begin("backup", (step) => make("auto", password, false, step), true); await j.done;
    last = { day, tries: count, ok: j.state === "done", at: new Date().toISOString(), error: j.error, name: j.result?.name || null }; saveState({ auto: last }); made = view(j);
    if (j.error) { console.warn(`[backup] automático falhou: ${j.error}`); if (count >= 3 && OUT.mail.on(c)) await mailFailure(j.error).catch((e) => console.warn("[backup] aviso por e-mail:", e.message)); }
  }
  if (!last.ok || !last.name || !fs.existsSync(path.join(backupDir(), last.name))) return made;
  for (const way of Object.keys(OUT)) {
    const sent = readState()[way] || {}; if (!OUT[way].on(c) || job?.state === "running" || (sent.day === day && (sent.done || sent.tries >= 3))) continue;
    const j = beginSend(way, c, last.name, { auto: true, extra: (ok) => ({ day, done: ok, tries: sent.day === day ? sent.tries + 1 : 1 }) }); await j.done; made ||= view(j);
  }
  dropSent(c); return made;
}

/* ---------- baixar: link curto, para o navegador baixar direto no disco ---------- */
const links = new Map();
export async function makeLink(name, actor) {
  const file = pathOf(name); if (!fs.existsSync(file)) throw bad(404, "BACKUP_NOT_FOUND", "Backup não encontrado. Atualize a página.");
  for (const [k, v] of links) if (v.until < Date.now()) links.delete(k);
  const token = crypto.randomBytes(32).toString("hex"); links.set(token, { name, file, until: Date.now() + 300_000 });
  await audit({ actor, action: "backup.download", entityType: "backup", entityId: name }); saveState({ download: { name, at: new Date().toISOString() } });
  return { path: `/api/v1/backup-download/${token}` };
}
export function fileOfLink(token) { const l = links.get(String(token)); return l && l.until > Date.now() && fs.existsSync(l.file) ? l : null; }

/* ---------- enviar um arquivo, em pedaços que passam em qualquer nginx ---------- */
export const PIECE = 900 * 1024; const MAX_FILE = 8 * 1024 ** 3; let upload = null;
const uploadPath = (id) => path.join(backupDir(), `.envio-${id}`);
export async function beginUpload({ size }) {
  if (size > MAX_FILE) throw bad(413, "FILE_TOO_LARGE", "O arquivo é grande demais."); await fsp.mkdir(backupDir(), { recursive: true, mode: 0o700 });
  const s = await fsp.statfs(backupDir()); if (s.bavail * s.bsize < size + 300 * 1024 * 1024) throw bad(422, "BACKUP_DISK", "Não há espaço livre no disco para receber este arquivo.");
  for (const n of await fsp.readdir(backupDir())) if (n.startsWith(".envio-")) await fsp.rm(path.join(backupDir(), n), { force: true }); // um envio por vez: o anterior foi abandonado
  upload = { id: randomId(), size, got: 0, busy: false }; await fsp.writeFile(uploadPath(upload.id), "", { mode: 0o600 }); return { id: upload.id, piece: PIECE };
}
const mine = (id) => { if (!upload || upload.id !== id) throw bad(404, "UPLOAD_NOT_FOUND", "Este envio não existe mais. Comece de novo."); return upload; };
/** Devolve quanto já chegou: se a internet cair, a tela continua de onde parou. */
export async function addPiece(id, offset, data) {
  const u = mine(id); if (offset !== u.got || u.busy) return { got: u.got }; if (!data.length || u.got + data.length > u.size) throw bad(400, "UPLOAD_INVALID", "Pedaço inválido. Comece o envio de novo.");
  u.busy = true; try { await fsp.appendFile(uploadPath(id), data); u.got += data.length; } finally { u.busy = false; } return { got: u.got };
}
export async function endUpload(id, actor) {
  const u = mine(id); if (u.got !== u.size) throw bad(409, "UPLOAD_INCOMPLETE", "O arquivo ainda não chegou inteiro."); const from = uploadPath(id);
  try { await headerOf(from); } catch (e) { upload = null; await fsp.rm(from, { force: true }); throw asApp(e); }
  const name = newName("enviado"); await fsp.rename(from, path.join(backupDir(), name)); upload = null; await prune("enviado");
  await audit({ actor, action: "backup.upload", entityType: "backup", entityId: name, metadata: { size: u.size } }); return { name };
}

/* ---------- restaurar ---------- */
const drop = async () => { if (opened) { const o = opened; opened = null; clearTimeout(o.timer); await discard(o.work); } };
/** Abre o arquivo com a senha dele e mostra o que tem dentro. Não muda nada. */
export async function startCheck(name, password) {
  const file = pathOf(name); if (!fs.existsSync(file)) throw bad(404, "BACKUP_NOT_FOUND", "Backup não encontrado. Atualize a página."); if (job?.state !== "running") await drop();
  return view(begin("check", async (step) => {
    step("Abrindo e conferindo o arquivo"); const secret = password || passwordOf(await readConfig()); const { work, summary } = await openBackup({ file, password: secret, dir: backupDir() });
    const id = randomId(); opened = { id, work, name, password: secret, timer: setTimeout(() => { void drop(); }, 1_800_000) }; opened.timer.unref?.(); return { ...summary, checkId: id, name };
  }));
}
let restoring = false; export const isRestoring = () => restoring; const stops = [];
/** O server.js registra aqui o que precisa parar antes de trocar o banco (rotinas, tempo real, conexões). */
export const beforeRestore = (fn) => stops.push(fn);
const leave = () => setTimeout(() => process.exit(0), process.env.NODE_ENV === "test" ? 50 : 1500); // o PM2 sobe de novo, já com o banco e as chaves restaurados
export async function startRestore({ checkId, accountPassword, test = false }, actor, { exit = leave } = {}) {
  await confirmAccount(actor, accountPassword); if (!opened || opened.id !== checkId) throw bad(409, "BACKUP_CHECK_EXPIRED", "A conferência venceu. Confira o arquivo de novo.");
  if (job?.state === "running") throw bad(409, "BACKUP_BUSY", `O servidor está ocupado: ${job.step}. Espere terminar.`);
  const o = opened; opened = null; clearTimeout(o.timer); const ticket = crypto.randomBytes(32).toString("hex");
  const mark = (patch) => saveState({ restore: { ...readState().restore, ...patch } });
  saveState({ restore: { ticket: sha256(ticket), name: o.name, test, state: "running", step: "Preparando", startedAt: new Date().toISOString(), finishedAt: null, error: null, result: null } });
  await audit({ actor, action: "backup.restore.start", entityType: "backup", entityId: o.name, metadata: { test } });
  const j = begin("restore", async (step) => {
    const tell = (s) => { step(s); mark({ step: s }); };
    try {
      tell("Guardando como está agora"); await make("antes", o.password, false, () => {});
      const result = await applyBackup({ work: o.work, databaseUrl: env.databaseUrl, test, onStep: tell, mark: sha256(ticket), stop: async () => { restoring = true; for (const fn of stops) await Promise.resolve().then(fn).catch((e) => console.warn("[backup] parada:", e.message)); await sequelize.close().catch(() => {}); } });
      mark({ state: "ok", step: "Reiniciando", finishedAt: new Date().toISOString(), result }); return result;
    } catch (e) { const known = e instanceof BackupError || e instanceof AppError; if (!known) console.error("[backup]", e.stack || e.message); mark({ state: "error", finishedAt: new Date().toISOString(), error: known ? e.message : "Algo inesperado falhou. Veja o log do backend." }); throw e; }
    finally { await discard(o.work); }
  });
  void j.done.then(() => { if (restoring) exit(); }); // com o banco fechado, só reiniciando
  return { ticket };
}
/** Andamento para quem começou a restauração: a sessão do painel cai junto com o banco antigo, então quem prova é o tíquete. */
export function restoreStatus(ticket) {
  const r = readState().restore; if (!r || sha256(String(ticket)) !== r.ticket) return null;
  const { state, error } = r; const online = state === "ok" ? Date.parse(r.finishedAt) < BOOT : state === "error" && !restoring; // deu certo: só depois de reiniciar com o banco novo
  return { state, step: r.step, error, online, result: r.result, test: r.test };
}
/** Servidor de teste → servidor de verdade: liga as automações e reinicia. */
export async function enableAutomation(accountPassword, actor, { exit = leave } = {}) {
  await confirmAccount(actor, accountPassword);
  const text = await fsp.readFile(ENV_FILE, "utf8"); const tmp = `${ENV_FILE}.novo`; await fsp.writeFile(tmp, mergeEnv(text, { ENABLE_SCHEDULER: "true" }), { mode: 0o600 }); await fsp.rename(tmp, ENV_FILE);
  await audit({ actor, action: "backup.automation.on", entityType: "backup" }); exit(); return { ok: true };
}

export async function overview() {
  const c = await readConfig(); const s = readState(); const [files, sizes, to] = await Promise.all([listFiles(), folderSizes(), mailTargets()]); const disk = await fsp.statfs(backupDir()).catch(() => fsp.statfs(os.homedir()));
  const last = s.restore && { name: s.restore.name, state: s.restore.state, error: s.restore.error, at: s.restore.finishedAt || s.restore.startedAt, result: s.restore.result, test: s.restore.test };
  return { ready: !!passwordOf(c), auto: c.auto !== false, passwordAt: c.passwordAt || null, files, sizes, free: disk.bavail * disk.bsize, last: s.last || null, lastAuto: s.auto || null, lastDownload: s.download || null, mail: { on: c.mail !== false, configured: env.mail.configured, to, at: s.mail?.at || null, sentAt: s.mail?.sentAt || null, error: s.mail?.error || null }, drive: { on: !!driveOf(c), at: s.drive?.at || null, sentAt: s.drive?.sentAt || null, error: s.drive?.error || null, mode: s.drive?.mode || "old" }, sends: s.sends || [], lastRestore: last || null, automation: env.enableScheduler, job: currentJob() };
}
/**
 * Antes de abrir as portas: limpa sobras e, se a VPS caiu no meio de uma restauração, descobre como o banco ficou.
 * Banco já trocado: coloca também as chaves dele (o .env.novo fica pronto antes da troca). Devolve true se o processo precisa reiniciar para lê-las.
 */
export async function recover() {
  await sweepWork(backupDir()); const envFile = await fsp.realpath(ENV_FILE).catch(() => ENV_FILE); const nextFile = `${envFile}.novo`; const r = readState().restore;
  if (r?.state !== "running") { await fsp.rm(nextFile, { force: true }).catch(() => {}); return false; }
  const swapped = await wasSwapped(env.databaseUrl, r.ticket); let keys = false;
  if (swapped && fs.existsSync(nextFile)) { await fsp.copyFile(envFile, `${envFile}.antes-da-restauracao`).then(() => fsp.chmod(`${envFile}.antes-da-restauracao`, 0o600)).catch(() => {}); await fsp.rename(nextFile, envFile); keys = true; } else await fsp.rm(nextFile, { force: true }).catch(() => {});
  saveState({ restore: { ...r, state: "error", finishedAt: new Date().toISOString(), error: swapped ? "O servidor caiu no meio da restauração, com o banco já trocado. Entre com a conta do servidor antigo e restaure o mesmo arquivo de novo para terminar." : "O servidor caiu no meio da restauração. O banco ficou como estava antes." } });
  return keys;
}
