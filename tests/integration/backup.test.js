import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import crypto, { randomUUID } from "node:crypto"; import pg from "pg";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado. Este teste não apaga o banco.");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backup-teste-")); process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.BACKUP_DIR = path.join(dir, "backups");
process.env.SMTP_HOST = "127.0.0.1"; process.env.MAIL_FROM = "Teste <teste@backup.test>";
const { createApp } = await import("../../src/app.js"); const db = await import("../../src/db/models/index.js"); const { hashPassword } = await import("../../src/shared/crypto.js");
const core = await import("../../src/modules/backup/backup.core.js"); const svc = await import("../../src/modules/backup/backup.service.js"); const { unseal } = await import("../../src/modules/backup/backup.file.js");
const password = "Only-for-local-tests-2026!"; const secret = "senha do backup de teste"; const suffix = randomUUID().slice(0, 8); let server; let base; let root; let support; let saved;
const call = async (url, { auth = root, method = "GET", body, raw } = {}) => {
  const r = await fetch(`${base}/api/v1${url}`, { method, headers: { ...(raw ? { "Content-Type": "application/octet-stream" } : { "Content-Type": "application/json" }), ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: raw || (body ? JSON.stringify(body) : undefined) });
  return { status: r.status, data: await r.json().catch(() => null) };
};
const waitJob = async () => { for (;;) { const { data } = await call("/admin/backup/job"); if (data.job.state !== "running") return data.job; await new Promise((ok) => setTimeout(ok, 50)); } };
before(async () => {
  saved = (await db.PlatformSetting.findByPk("superadmin.backup"))?.value; await db.PlatformSetting.destroy({ where: { key: "superadmin.backup" } });
  const passwordHash = await hashPassword(password); const make = async (role) => { const email = `${role}-${suffix}@backup.test`; await db.AdminUser.create({ name: role, email, role, status: "active", passwordHash }); return email; };
  const emails = [await make("superadmin"), await make("support")]; server = createApp().listen(0, "127.0.0.1"); await new Promise((ok) => server.once("listening", ok)); base = `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => { const r = await call("/auth/login", { auth: null, method: "POST", body: { email, password, audience: "admin" } }); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data.accessToken; };
  root = await login(emails[0]); support = await login(emails[1]);
});
after(async () => {
  await db.PlatformSetting.destroy({ where: { key: "superadmin.backup" } }); if (saved) await db.PlatformSetting.create({ key: "superadmin.backup", value: saved });
  server.closeAllConnections(); server.close(); await db.sequelize.close(); fs.rmSync(dir, { recursive: true, force: true });
});

const box = []; let refuse = null; // correio de mentira: guarda o que sai ou recusa com o erro escolhido
const { setTransport } = await import("../../src/modules/mail/mail.transport.js"); setTransport({ sendMail: async (m) => { const e = refuse?.(m); if (e) throw e; box.push(m); } });
test("só o superadmin chega no backup, e a senha do backup pede a senha da conta", async () => {
  assert.equal((await call("/admin/backup", { auth: null })).status, 401); assert.equal((await call("/admin/backup", { auth: support })).status, 403);
  assert.equal((await call("/admin/backup")).data.ready, false); assert.equal((await call("/admin/backup/run", { method: "POST", body: {} })).status, 422);
  const put = (body) => call("/admin/backup/config", { method: "PUT", body }); assert.equal((await put({ password: "curta", accountPassword: password })).status, 400);
  assert.equal((await put({ password: secret, accountPassword: "errada" })).status, 403); const ok = await put({ password: secret, accountPassword: password }); assert.equal(ok.status, 200); assert.equal(ok.data.ready, true);
  assert.ok(!JSON.stringify(ok.data).includes(secret)); assert.ok(!JSON.stringify((await db.PlatformSetting.findByPk("superadmin.backup")).value).includes(secret));
});

test("faz o backup, baixa por link curto e nada dentro dele é legível sem a senha", async () => {
  assert.equal((await call("/admin/backup/run", { method: "POST", body: {} })).status, 202); const j = await waitJob(); assert.equal(j.state, "done", j.error); const { data } = await call("/admin/backup"); assert.equal(data.files.length, 1); const [f] = data.files; assert.equal(f.kind, "manual");
  const file = path.join(process.env.BACKUP_DIR, f.name); assert.equal(fs.statSync(file).mode & 0o777, 0o600); const body = fs.readFileSync(file);
  for (const x of ["admin_users", "ENCRYPTION_KEY", `superadmin-${suffix}`, process.env.JWT_SECRET].filter(Boolean)) assert.ok(!body.includes(x), x);
  const link = (await call(`/admin/backup/files/${f.name}/link`, { method: "POST", body: {} })).data.path; const got = Buffer.from(await (await fetch(base + link)).arrayBuffer()); assert.ok(got.equals(body));
  assert.equal((await fetch(`${base}/api/v1/backup-download/${"0".repeat(64)}`)).status, 404); assert.equal((await call(`/admin/backup/files/${encodeURIComponent("../../.env")}/link`, { method: "POST", body: {} })).status, 404);
  await assert.rejects(async () => { for await (const _ of unseal(file, "outra senha qualquer")); }, /Senha do backup errada/); const broken = path.join(dir, "mexido"); const c = Buffer.from(body); c[Math.floor(c.length / 2)] ^= 1; fs.writeFileSync(broken, c); await assert.rejects(async () => { for await (const _ of unseal(broken, secret)); });
});

test("envia o arquivo em pedaços, repete pedaço sem estragar, e confere antes de restaurar", async () => {
  const { data } = await call("/admin/backup"); const body = fs.readFileSync(path.join(process.env.BACKUP_DIR, data.files[0].name)); const { data: up } = await call("/admin/backup/uploads", { method: "POST", body: { size: body.length } }); const half = Math.min(up.piece, Math.floor(body.length / 2));
  const put = (offset, raw) => call(`/admin/backup/uploads/${up.id}?offset=${offset}`, { method: "PUT", raw }); assert.equal((await put(0, body.subarray(0, half))).data.got, half); assert.equal((await put(0, body.subarray(0, half))).data.got, half); assert.equal((await call(`/admin/backup/uploads/${up.id}/end`, { method: "POST", body: {} })).status, 409);
  for (let at = half; at < body.length; at += up.piece) assert.equal((await put(at, body.subarray(at, at + up.piece))).status, 200); const end = await call(`/admin/backup/uploads/${up.id}/end`, { method: "POST", body: {} }); assert.equal(end.status, 200); assert.ok(fs.readFileSync(path.join(process.env.BACKUP_DIR, end.data.name)).equals(body));
  await call(`/admin/backup/files/${end.data.name}/check`, { method: "POST", body: { password: "senha errada aqui" } }); assert.match((await waitJob()).error, /Senha do backup errada/);
  await call(`/admin/backup/files/${end.data.name}/check`, { method: "POST", body: { password: secret } }); const ok = await waitJob(); assert.equal(ok.state, "done", ok.error); assert.equal(ok.result.pending, 0);
  const go = (x) => call("/admin/backup/restore", { method: "POST", body: { checkId: ok.result.checkId, accountPassword: password, confirmation: "RESTAURAR", test: false, ...x } }); assert.equal((await go({ confirmation: "sim" })).status, 400); assert.equal((await go({ accountPassword: "errada" })).status, 403); assert.equal((await go({ checkId: "0".repeat(32) })).status, 409);
  const fake = Buffer.alloc(200, 1); const { data: bad } = await call("/admin/backup/uploads", { method: "POST", body: { size: 200 } }); await call(`/admin/backup/uploads/${bad.id}?offset=0`, { method: "PUT", raw: fake }); assert.equal((await call(`/admin/backup/uploads/${bad.id}/end`, { method: "POST", body: {} })).status, 422);
});

test("automático: um por dia, depois das 4h, guarda os 7 últimos e respeita o desligado", async () => {
  const at = (day, hour) => new Date(`2030-03-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:30:00-03:00`); assert.equal(await svc.autoTick(at(1, 3)), null);
  assert.equal((await svc.autoTick(at(1, 4))).state, "done"); assert.equal(await svc.autoTick(at(1, 5)), null);
  for (let i = 1; i <= 8; i += 1) fs.copyFileSync(path.join(process.env.BACKUP_DIR, fs.readdirSync(process.env.BACKUP_DIR).find((f) => f.includes("-auto"))), path.join(process.env.BACKUP_DIR, `deltatv-2020-01-0${i}-04-00-00-auto.dtvbackup`));
  assert.equal((await svc.autoTick(at(2, 4))).state, "done"); const left = fs.readdirSync(process.env.BACKUP_DIR).filter((f) => f.includes("-auto")); assert.equal(left.length, 7); assert.ok(!left.some((f) => f.includes("2020-01-01"))); assert.ok(fs.readdirSync(process.env.BACKUP_DIR).some((f) => f.includes("-manual")));
  await call("/admin/backup/config", { method: "PUT", body: { auto: false, accountPassword: password } }); assert.equal(await svc.autoTick(at(3, 4)), null);
});

test("e-mail: vai depois do backup da madrugada, uma vez por dia, em partes quando não cabe, sem a senha e sem repetir o backup", async () => {
  const at = (day, hour) => new Date(`2031-03-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:30:00-03:00`); const autos = () => fs.readdirSync(process.env.BACKUP_DIR).filter((f) => f.includes("-auto")).length; const put = (body) => call("/admin/backup/config", { method: "PUT", body: { accountPassword: password, ...body } });
  for (const f of fs.readdirSync(process.env.BACKUP_DIR)) if (f.includes("-auto")) fs.rmSync(path.join(process.env.BACKUP_DIR, f)); await put({ auto: true }); box.length = 0;
  await svc.autoTick(at(1, 4)); assert.equal(box.length, 1); const [m] = box; assert.ok(m.to.includes(`superadmin-${suffix}@backup.test`)); assert.ok(!m.to.includes("support-")); assert.ok(!JSON.stringify([m.subject, m.text, m.html]).includes(secret));
  assert.ok(m.attachments[0].content.equals(fs.readFileSync(path.join(process.env.BACKUP_DIR, m.attachments[0].filename)))); assert.equal(await svc.autoTick(at(1, 5)), null); assert.equal(box.length, 1); const { mail } = (await call("/admin/backup")).data; assert.equal(mail.error, null); assert.ok(mail.sentAt);
  await new Promise((ok) => setTimeout(ok, 1100)); refuse = () => new Error("caixa fora do ar"); const before = autos(); for (let i = 0; i < 5; i += 1) await svc.autoTick(at(2, 4)); assert.equal(autos(), before + 1); assert.match((await call("/admin/backup")).data.mail.error, /caixa fora do ar/); refuse = null; assert.equal(await svc.autoTick(at(2, 6)), null); // 3 tentativas e para
  const { mailBackup } = await import("../../src/modules/backup/backup.mail.js"); const file = path.join(process.env.BACKUP_DIR, fs.readdirSync(process.env.BACKUP_DIR).find((f) => f.includes("-manual"))); const whole = fs.readFileSync(file); const big = Math.ceil(whole.length / 2) + 1; const small = Math.ceil(whole.length / 5) + 1;
  box.length = 0; refuse = (x) => (x.attachments[0].content.length > small ? Object.assign(new Error("552 5.3.4 Message size exceeds fixed limit"), { responseCode: 552 }) : null); const r = await mailBackup(file, { createdAt: new Date().toISOString(), sizes: [big, small] }); refuse = null; assert.equal(r.parts, 5); assert.deepEqual(box.map((x) => /-parte(\d)de5\.dtvbackup$/.exec(x.attachments[0].filename)[1]), ["1", "2", "3", "4", "5"]); assert.ok(Buffer.concat(box.map((x) => x.attachments[0].content)).equals(whole));
  box.length = 0; const where = process.env.PATH; process.env.PATH = "/nada"; for (let i = 0; i < 5; i += 1) await svc.autoTick(at(4, 4)); process.env.PATH = where; assert.equal(box.length, 1); assert.match(box[0].subject, /de hoje falhou/); assert.equal(box[0].attachments, undefined); // 3 falhas seguidas: um aviso só
  box.length = 0; await put({ mail: false }); await new Promise((ok) => setTimeout(ok, 1100)); assert.equal((await svc.autoTick(at(5, 4))).state, "done"); assert.equal(box.length, 0); const name = path.basename(file); assert.equal((await call(`/admin/backup/files/${name}/send/mail`, { auth: support, method: "POST", body: {} })).status, 403);
  assert.equal((await call(`/admin/backup/files/${name}/send/mail`, { method: "POST", body: {} })).status, 202); assert.equal((await waitJob()).state, "done"); assert.equal(box.length, 1);
});

test("Google Drive: arquivo inteiro na pasta do dia, continua se a internet cair, apaga os velhos, explica os erros e ainda aceita o script antigo", async () => {
  const { fakeGoogle } = await import("../helpers/fake-google.js"); const real = globalThis.fetch; let code = ""; let mode = "ok"; let limit = Infinity; let api = true; let trouble = []; let scopes = { rede: true, drive: true }; const out = path.join(dir, "drive"); const g = fakeGoogle({ code: () => code, dir: out, mode: () => mode, limit: () => limit, api: () => api, put: () => trouble.shift(), scopes: () => scopes });
  const fake = (u, i) => (/google/.test(new URL(u).hostname) ? g.fetch(u, i) : real(u, i)); globalThis.fetch = fake; const url = `https://script.google.com/macros/s/${"A".repeat(40)}/exec`; const put = (x, who = root) => call("/admin/backup/drive", { auth: who, method: "PUT", body: { url, accountPassword: password, ...x } });
  const day = (name) => `${name.slice(8, 18)}/${name}`; const read = (x) => fs.readFileSync(path.join(out, "Backups DeltaTV", x)); const state = async () => (await call("/admin/backup")).data;
  try {
    assert.equal((await call("/admin/backup/drive", { auth: support })).status, 403); const [{ data: { code: first } }, twin] = await Promise.all([call("/admin/backup/drive"), call("/admin/backup/drive")]); assert.equal(twin.data.code, first); assert.equal((await call("/admin/backup/drive")).data.code, first); // o código já colado continua valendo
    code = first.replace(/CHAVE = "\w+"/, 'CHAVE = "outra"'); const wrong = await put(); assert.equal(wrong.status, 422); assert.match(wrong.data.message, /chave antiga/); code = first;
    for (const [m, text] of [["login", /Qualquer pessoa/], ["apagado", /Qualquer pessoa/], ["offline", /falar com o Google/], ["sem-permissao", /função autorizar/], ["cheio", /cota/]]) { mode = m; const r = await put(); assert.equal(r.status, 422, m); assert.match(r.data.message, text); } mode = "ok";
    for (const bad of ["http://script.google.com/macros/s/x/exec", "https://script.google.com.mal.com/macros/s/" + "A".repeat(40) + "/exec", url.replace("/exec", "/dev"), "https://127.0.0.1/exec"]) assert.equal((await put({ url: bad })).status, 422, bad);
    assert.equal((await put({ accountPassword: "errada" })).status, 403); assert.equal((await state()).drive.on, false); const on = await put(); assert.equal(on.status, 200, JSON.stringify(on.data)); assert.deepEqual([on.data.drive.on, on.data.drive.mode], [true, "whole"]); assert.ok(!JSON.stringify(on.data).includes("A".repeat(40))); assert.deepEqual(g.tree(), []); // o teste não deixa arquivo
    const { name } = (await state()).files.find((f) => f.kind === "manual"); const file = path.join(process.env.BACKUP_DIR, name); const whole = fs.readFileSync(file); const send = async (x = name) => { assert.equal((await call(`/admin/backup/files/${x}/send/drive`, { method: "POST", body: {} })).status, 202); return waitJob(); };
    for (let i = 0; i < 2; i += 1) assert.equal((await send()).state, "done"); assert.equal(g.roots.length, 1); assert.deepEqual(g.tree(), [day(name)]); assert.ok(read(day(name)).equals(whole)); // inteiro, na pasta do dia, sem repetir
    const { driveBackup } = await import("../../src/modules/backup/backup.drive.js"); const key = /CHAVE = "(\w+)"/.exec(code)[1]; const bigName = "deltatv-2026-12-31-04-00-00-auto.dtvbackup"; const big = path.join(dir, bigName); const bytes = crypto.randomBytes(20 * 1024 * 1024 + 123); fs.writeFileSync(big, bytes); // 3 pedaços
    for (const t of [[], ["caiu"], ["gravou-e-caiu"], [null, "503", "caiu"], ["metade"], [null, null, "gravou-e-caiu"]]) { trouble = [...t]; const seen = []; const r = await driveBackup(big, { url, key, onStep: (_s, n) => seen.push(n) }); assert.deepEqual([r.parts, r.mode], [1, "whole"], t.join()); assert.ok(read(day(bigName)).equals(bytes), t.join()); assert.equal(seen.at(-1), 100); assert.deepEqual(seen, [...seen].sort((a, b) => a - b)); }
    trouble = Array(30).fill("caiu"); await assert.rejects(driveBackup(big, { url, key }), /parou no meio/); trouble = ["cheio"]; await assert.rejects(driveBackup(big, { url, key }), /sem espaço/); trouble = []; assert.deepEqual(g.tree(), [day(name), day(bigName)].sort());
    const folders = g.roots[0].folders; folders.find((d) => d.getName() === "2026-12-31").created = new Date(Date.now() - 31 * 86_400_000); g.roots[0].createFolder("Minhas fotos").created = new Date(0); await send(); assert.deepEqual(g.tree(), [day(name)]); assert.equal(folders.find((d) => d.getName() === "Minhas fotos").trashed, false); // só sai pasta de dia velha
    assert.match(first, /^function autorizar/m); assert.ok(first.indexOf("function autorizar") < first.indexOf("function doGet")); // é a primeira: já vem escolhida no editor
    scopes = { rede: false, drive: true }; const denied = await put(); assert.equal(denied.status, 422); assert.match(denied.data.message, /função autorizar.*Executar.*caixinhas/); assert.throws(() => g.run("autorizar"), /PEDIDO DE AUTORIZAÇÃO/); // o caso da atualização: Drive liberado, rede não
    assert.equal((await send()).state, "done"); assert.equal((await state()).drive.mode, "permission"); assert.ok(read(day(name)).equals(whole)); scopes = { rede: true, drive: true }; assert.match(g.run("autorizar"), /TUDO CERTO/); assert.equal((await put()).data.drive.mode, "whole"); // autorizou: o mesmo endereço passa
    api = false; assert.match(g.run("autorizar"), /FALTA O DRIVE API/); assert.equal((await put()).data.drive.mode, "api"); assert.equal((await send()).state, "done"); assert.equal((await state()).drive.mode, "api"); assert.ok(read(day(name)).equals(whole)); api = true; // sem o serviço Drive API: vai mesmo assim
    const old = first.replace("versao: 2, ", "").replace('p.acao === "inicio"', "false"); code = old; const small = Math.ceil(whole.length / 11) + 1; limit = small * 2; const r = await driveBackup(file, { url, key, sizes: [Math.ceil(whole.length / 2), small] }); limit = Infinity; assert.deepEqual([r.parts, r.mode], [11, "old"]); // script antigo, e estourou no Google: partes menores
    assert.ok(Buffer.concat(g.tree().map(read)).equals(whole)); g.roots[0].createFile({ name: name.replace(".", "-parte1de2."), bytes: [1] }); g.roots[0].createFile({ name: "anotação.txt", bytes: [1] }); code = first; assert.equal((await put()).data.drive.mode, "whole"); await send(); assert.deepEqual(g.tree(), [day(name), "anotação.txt"].sort()); // código atualizado: as partes saem, até as soltas, e fica o inteiro
    const at = (d) => new Date(`2032-03-0${d}T04:30:00-03:00`); await call("/admin/backup/config", { method: "PUT", body: { mail: true, accountPassword: password } }); box.length = 0; refuse = () => new Error("caixa fora do ar"); await new Promise((ok) => setTimeout(ok, 1100)); await svc.autoTick(at(1)); refuse = null; let o = await state(); assert.match(o.mail.error, /fora do ar/); assert.equal(o.drive.error, null); assert.ok(o.drive.sentAt);
    const before = g.log.length; await svc.autoTick(at(1)); assert.equal(box.length, 1); assert.equal(g.log.length, before); // só o que falhou é repetido
    const [last, , failedMail] = (await state()).sends; assert.deepEqual([last.way, last.ok, last.auto], ["mail", true, true]); assert.deepEqual([failedMail.way, failedMail.ok], ["mail", false]); assert.match(failedMail.error, /fora do ar/); assert.ok(last.size > 0 && last.parts === 1 && last.seconds >= 0);
    let free; const wait = new Promise((ok) => { free = ok; }); globalThis.fetch = async (u, i) => { if (/google/.test(new URL(u).hostname)) await wait; return fake(u, i); }; // Google lento: dá para ver o que está andando, e quem tenta outro recebe o motivo
    await call(`/admin/backup/files/${name}/send/drive`, { method: "POST", body: {} }); await new Promise((ok) => setTimeout(ok, 100)); const { job } = (await call("/admin/backup/job")).data; assert.deepEqual([job.type, job.state, job.auto, job.step], ["drive", "running", false, "Enviando ao Google Drive"]); const second = await call("/admin/backup/run", { method: "POST", body: {} }); assert.equal(second.status, 409); assert.match(second.data.message, /Enviando ao Google Drive/); free(); assert.equal((await waitJob()).state, "done"); globalThis.fetch = fake;
    mode = "apagado"; assert.equal((await send()).state, "error"); mode = "ok"; o = await state(); assert.equal(o.sends[0].ok, false); assert.equal(o.drive.error, o.sends[0].error); assert.ok(o.drive.sentAt); assert.ok(o.sends.length <= 30);
    o = (await put({ url: null })).data; assert.equal(o.drive.on, false); assert.equal((await call(`/admin/backup/files/${name}/send/drive`, { method: "POST", body: {} })).status, 422);
  } finally { globalThis.fetch = real; }
});

test("restaura em um banco vazio: tudo igual, chaves no .env, e volta atrás se a atualização falhar", async (t) => {
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL_TEST }); await admin.connect(); const name = `restaura_${suffix}`;
  try { await admin.query(`CREATE DATABASE ${name}`); } catch { await admin.end(); return t.skip("este usuário do PostgreSQL não pode criar bancos"); }
  const u = new URL(process.env.DATABASE_URL_TEST); u.pathname = `/${name}`; const url = u.toString(); const q = async (to, sql) => { const c = new pg.Client({ connectionString: to }); await c.connect(); try { return (await c.query(sql)).rows; } finally { await c.end(); } };
  try {
    await q(url, `CREATE TABLE "SequelizeMeta"(name text); CREATE TABLE lixo(id int)`); const envFile = path.join(dir, ".env"); const text = "# meu comentário\nPORT=4999\nDATABASE_URL=postgres://nova\nENCRYPTION_KEY=velha\n"; fs.writeFileSync(envFile, text);
    const file = path.join(process.env.BACKUP_DIR, fs.readdirSync(process.env.BACKUP_DIR).find((f) => f.includes("-manual"))); const shape = `SELECT (SELECT count(*) FROM pg_indexes WHERE schemaname='public')::int i, (SELECT count(*) FROM pg_constraint)::int c, (SELECT count(*) FROM information_schema.triggers)::int g, (SELECT count(*) FROM "SequelizeMeta")::int m`;
    const first = await core.openBackup({ file, password: secret, dir: process.env.BACKUP_DIR, envFile }); fs.writeFileSync(path.join(first.work, "banco.dump"), "estragado"); await assert.rejects(core.applyBackup({ work: first.work, databaseUrl: url, envFile })); await core.discard(first.work);
    assert.equal((await q(url, "SELECT to_regclass('lixo') AS t"))[0].t, "lixo"); assert.equal(fs.readFileSync(envFile, "utf8"), text); assert.ok(!fs.existsSync(`${envFile}.novo`));
    const { work } = await core.openBackup({ file, password: secret, dir: process.env.BACKUP_DIR, envFile }); const steps = []; const done = await core.applyBackup({ work, databaseUrl: url, envFile, test: true, onStep: (s) => steps.push(s) }); await core.discard(work);
    assert.deepEqual(await q(url, shape), await q(process.env.DATABASE_URL_TEST, shape)); assert.equal((await q(url, "SELECT to_regclass('lixo') AS t"))[0].t, null); assert.equal((await q(url, `SELECT count(*)::int n FROM admin_users WHERE email LIKE '%${suffix}@backup.test'`))[0].n, 2);
    const now = fs.readFileSync(envFile, "utf8"); assert.match(now, /^# meu comentário\nPORT=4999\nDATABASE_URL=postgres:\/\/nova\n/); assert.doesNotMatch(now, /ENCRYPTION_KEY=velha/); assert.match(now, /ENABLE_SCHEDULER=false/); assert.ok(done.env.includes("ENCRYPTION_KEY")); assert.equal(fs.readFileSync(`${envFile}.antes-da-restauracao`, "utf8"), text);
  } finally { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); }
});
