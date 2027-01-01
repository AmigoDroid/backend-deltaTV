/*
 * Fazer e restaurar o backup completo. Não usa o sequelize nem o resto do sistema: serve ao painel e ao script de emergência (scripts/restaurar-backup.mjs).
 *
 * Dentro do .dtvbackup vai um tar com:
 *   manifesto.json   versão, migrations, quantidades e tamanhos
 *   servidor.json    variáveis do .env (as chaves que abrem as senhas guardadas no banco, e as integrações)
 *   banco.dump       pg_dump do banco inteiro
 *   arquivos/        imagens dos temas, da Loja e do white label; pacotes dos aplicativos, se pedido
 *
 * A restauração do banco é uma transação só: ou troca tudo, ou nada muda. Se algo falhar depois dela, o banco de antes volta.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";
import { BackupError, headerOf, seal, unseal } from "./backup.file.js";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const MIGRATIONS = path.join(ROOT, "src/db/migrations"); const CLI = path.join(ROOT, "node_modules/sequelize-cli/lib/sequelize");
export const ENV_FILE = path.join(ROOT, ".env");
const at = (v, def) => path.resolve(ROOT, v || def); const E = process.env;
/** Pastas de arquivos enviados pelo painel. `packages`: o que é pacote de aplicativo, grande, e só entra se pedido. */
export const FOLDERS = {
  temas: { dir: () => at(E.APP_THEME_DIR, "storage/app-themes") },
  loja: { dir: () => at(E.STORE_DIR, "storage/store"), packages: (n) => !/\.(png|jpg|webp)$/.test(n) },
  "white-label": { dir: () => path.resolve(E.WHITE_LABEL_ASSETS_DIR || "./storage/white-label-assets") },
  downloads: { dir: () => at(E.DOWNLOADS_DIR, "storage/downloads"), packages: () => true },
};
/** Sem estas, o que está cifrado no banco não abre e os acessos caem: são sempre trocadas pelas do backup. */
export const KEYS = ["ENCRYPTION_KEY", "CODE_PEPPER", "JWT_SECRET", "WEBHOOK_SECRET"];
/** Coisas desta máquina: nunca vêm do backup. */
const LOCAL = /^(DATABASE_URL|NODE_ENV|NODE_OPTIONS|PORT|HOST|API_BIND_HOST|TRUST_PROXY|DB_.*|.*_(DIR|PATH|SANDBOX)|ADMIN_(EMAIL|PASSWORD)|RATE_LIMIT_DISABLED|ALLOW_PRIVATE_SOURCES|ENABLE_SCHEDULER|PUBLIC_BASE_URL)$/;
const fail = (code, message) => new BackupError(code, message);
const MB = 1024 * 1024; const mb = (n) => `${(n / MB).toFixed(n < 10 * MB ? 1 : 0).replace(".", ",")} MB`;

/* ---------- programas do PostgreSQL ---------- */
/** Acesso pelo ambiente, e não na linha de comando: a senha do banco não aparece na lista de processos. */
function pgEnv(url) {
  let u; try { u = new URL(url); } catch { throw fail("BACKUP_DATABASE", "DATABASE_URL do .env não é um endereço válido."); }
  const ssl = u.searchParams.get("sslmode") || (E.DB_SSL === "true" ? (E.DB_SSL_STRICT === "false" ? "require" : "verify-full") : "");
  return { ...E, PGHOST: decodeURIComponent(u.searchParams.get("host") || u.hostname), PGPORT: u.port || "5432", PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: decodeURIComponent(u.pathname.slice(1)),
    PGOPTIONS: "-c statement_timeout=0 -c idle_in_transaction_session_timeout=0", ...(ssl ? { PGSSLMODE: ssl } : {}) };
}
function start(cmd, args, { env = E, cwd = ROOT, stdin = "ignore", stdout = "ignore" } = {}) {
  const p = spawn(cmd, args, { env, cwd, stdio: [stdin, stdout, "pipe"] }); let err = "";
  p.stderr.on("data", (d) => { err = (err + d).slice(-3000); });
  p.ended = new Promise((ok, no) => {
    p.on("error", (e) => no(e.code === "ENOENT" ? fail("BACKUP_TOOL", `O programa ${cmd} não está instalado nesta VPS. Instale com: sudo apt install ${cmd === "tar" ? "tar" : "postgresql-client"}`) : e));
    p.on("close", (code) => ok({ code, err: err.trim() }));
  });
  p.ended.catch(() => {}); return p;
}
async function run(cmd, args, options = {}) {
  let out = ""; const p = start(cmd, args, { ...options, stdout: options.stdout || "pipe" }); p.stdout?.on("data", (d) => { if (out.length < 8 * MB) out += d; });
  return { ...(await p.ended), out };
}
/** A última linha útil do erro, sem endereço nem senha. */
const why = (err) => (/lock timeout/i.test(err) ? "outro programa está usando o banco. Feche o que estiver aberto nele (pgAdmin, DBeaver, script) e tente de novo" : String(err).split("\n").filter((l) => /error|erro|fatal|could not|não/i.test(l)).at(-1) || String(err).split("\n").at(-1) || "sem detalhe").replace(/^\S*(psql|pg_restore|pg_dump):\s*(\S+\.sql:\d+:\s*)?/, "").replace(/\S*\/\.trabalho-\S+:\s*/g, "").replace(/^ERROR:\s*/, "").replace(/postgres(ql)?:\/\/\S+/g, "(endereço)").replace(/[.\s]+$/, "").slice(0, 300);
const withDb = async (url, fn) => { const c = new pg.Client({ connectionString: url, ...(E.DB_SSL === "true" ? { ssl: { rejectUnauthorized: E.DB_SSL_STRICT !== "false" } } : {}) }); await c.connect(); try { return await fn(c); } finally { await c.end().catch(() => {}); } };
async function dumpTo(databaseUrl, file) {
  const r = await run("pg_dump", ["--format=custom", "--no-owner", "--no-privileges", `--file=${file}`], { env: pgEnv(databaseUrl) });
  if (r.code !== 0) throw fail("BACKUP_DUMP", /version mismatch/i.test(r.err) ? "O pg_dump desta VPS é mais antigo que o PostgreSQL. Instale o postgresql-client da mesma versão do banco." : `O banco não pôde ser copiado: ${why(r.err)}`);
  await fsp.chmod(file, 0o600); await listOf(file);
}
/** Índice do dump; confere que ele abre e que tem os dados. */
async function listOf(file) {
  const r = await run("pg_restore", ["--list", file]);
  if (r.code !== 0) throw fail("BACKUP_DUMP", /unsupported version/i.test(r.err) ? "O PostgreSQL desta VPS é mais antigo que o do backup. Instale a mesma versão ou uma mais nova." : `A cópia do banco não abre: ${why(r.err)}`);
  if (!/ TABLE DATA /.test(r.out)) throw fail("BACKUP_DUMP", "A cópia do banco está vazia.");
  return r.out;
}
const free = async (dir) => { await fsp.mkdir(dir, { recursive: true, mode: 0o700 }); const s = await fsp.statfs(dir); return s.bavail * s.bsize; };
async function needSpace(dir, bytes) { const have = await free(dir); if (have < bytes + 200 * MB) throw fail("BACKUP_DISK", `Falta espaço no disco: precisa de ${mb(bytes + 200 * MB)} e há ${mb(have)} livres.`); }

/* ---------- arquivos ---------- */
const SAFE = /^[\w-][\w.-]{0,180}$/;
/** Arquivos de uma pasta (e uma subpasta, no white label), só os comuns e com nome simples. */
async function filesIn(dir, packages) {
  const out = []; const see = async (sub) => {
    let list; try { list = await fsp.readdir(path.join(dir, sub), { withFileTypes: true }); } catch { return; }
    for (const f of list) {
      if (!SAFE.test(f.name) || f.name.endsWith(".part")) continue;
      if (f.isDirectory() && !sub) { await see(f.name); continue; }
      if (!f.isFile()) continue;
      const name = sub ? `${sub}/${f.name}` : f.name; const { size } = await fsp.stat(path.join(dir, name)).catch(() => ({ size: -1 }));
      if (size >= 0) out.push({ name, size, big: !!packages?.(f.name) });
    }
  };
  await see(""); return out;
}
/** Tamanho das pastas, para a tela: { images, packages } em bytes. */
export async function folderSizes() {
  const t = { images: 0, packages: 0 }; for (const f of Object.values(FOLDERS)) for (const x of await filesIn(f.dir(), f.packages)) t[x.big ? "packages" : "images"] += x.size;
  return t;
}
const appVersion = () => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version; } catch { return ""; } };
const readEnv = (file = ENV_FILE) => { try { return dotenv.parse(fs.readFileSync(file)); } catch { return {}; } };
export const codeMigrations = () => fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith(".cjs")).sort();
const newWork = async (dir) => { await fsp.mkdir(dir, { recursive: true, mode: 0o700 }); return fsp.mkdtemp(path.join(dir, ".trabalho-")); };

/**
 * Faz o backup em `dir`/`name`. `keys`: as chaves em uso agora (KEYS). Grava com outro nome e só troca no fim: um arquivo na lista está sempre completo.
 */
export async function createBackup({ databaseUrl, dir, name, password, kind, keys, includePackages = false, onStep = () => {} }) {
  const work = await newWork(dir); const part = path.join(dir, `${name}.parcial`);
  try {
    const info = await withDb(databaseUrl, async (c) => {
      const one = async (sql) => Number((await c.query(sql).catch(() => ({ rows: [{}] }))).rows[0]?.n ?? 0);
      return { dbBytes: await one("SELECT pg_database_size(current_database()) AS n"), pg: (await c.query("SHOW server_version")).rows[0].server_version,
        migrations: (await c.query(`SELECT name FROM "SequelizeMeta" ORDER BY name`)).rows.map((r) => r.name),
        counts: { clientes: await one("SELECT count(*) AS n FROM reseller_clients"), tvs: await one("SELECT count(*) AS n FROM devices"), revendas: await one("SELECT count(*) AS n FROM partners WHERE status <> 'deleted'"), licencas: await one("SELECT count(*) AS n FROM licenses") } };
    });
    const files = []; const sizes = {}; await fsp.mkdir(path.join(work, "arquivos"));
    for (const [id, f] of Object.entries(FOLDERS)) {
      const list = (await filesIn(f.dir(), f.packages)).filter((x) => includePackages || !x.big); if (!list.length) continue;
      await fsp.symlink(f.dir(), path.join(work, "arquivos", id)); sizes[id] = { files: list.length, bytes: list.reduce((n, x) => n + x.size, 0) }; files.push(...list.map((x) => `arquivos/${id}/${x.name}`));
    }
    const extra = Object.values(sizes).reduce((n, x) => n + x.bytes, 0); await needSpace(dir, info.dbBytes + extra);
    onStep("Copiando o banco de dados"); await dumpTo(databaseUrl, path.join(work, "banco.dump"));
    const createdAt = new Date().toISOString(); const version = appVersion();
    await fsp.writeFile(path.join(work, "servidor.json"), JSON.stringify({ ...readEnv(), ...keys }), { mode: 0o600 });
    await fsp.writeFile(path.join(work, "manifesto.json"), JSON.stringify({ v: 1, createdAt, version, pg: info.pg, migrations: info.migrations, counts: info.counts, files: sizes, packages: includePackages, origin: E.PUBLIC_BASE_URL || "" }), { mode: 0o600 });
    onStep("Juntando e protegendo com a senha"); await fsp.rm(part, { force: true });
    const tar = start("tar", ["--create", "--dereference", "--file=-", `--directory=${work}`, "--null", "--files-from=-"], { stdin: "pipe", stdout: "pipe" });
    tar.stdin.on("error", () => {}); tar.stdin.end(["manifesto.json", "servidor.json", "banco.dump", ...files].join("\0") + "\0");
    await Promise.all([tar.ended, seal(tar.stdout, part, password, { createdAt, kind, version, packages: includePackages })]).then(([r]) => { if (r.code > 1) throw fail("BACKUP_FILES", `Os arquivos não puderam ser juntados: ${why(r.err)}`); }); // 1 = um arquivo mudou durante a leitura
    onStep("Conferindo o arquivo"); for await (const _ of unseal(part, password)); // abre até o fim, com a senha: o que está na lista funciona
    await fsp.rename(part, path.join(dir, name));
    return { name, size: (await fsp.stat(path.join(dir, name))).size, createdAt, counts: info.counts };
  } finally { await fsp.rm(part, { force: true }).catch(() => {}); await fsp.rm(work, { recursive: true, force: true }).catch(() => {}); }
}

/* ---------- restaurar ---------- */
/** Abre e confere tudo sem mudar nada. Devolve { work, summary }; `work` guarda o conteúdo aberto até applyBackup() ou discard(). */
export async function openBackup({ file, password, dir, envFile = ENV_FILE }) {
  const size = (await fsp.stat(file)).size; await needSpace(dir, size * 4); await headerOf(file); const work = await newWork(dir);
  try {
    const tar = start("tar", ["--extract", "--file=-", `--directory=${work}`, "--no-same-owner", "--no-same-permissions"], { stdin: "pipe" }); let open = true;
    const closed = new Promise((ok) => { for (const e of ["error", "close"]) tar.stdin.on(e, () => { open = false; ok(); }); }); tar.ended.then(() => { open = false; }, () => { open = false; });
    // O tar fecha assim que acha o fim do pacote; o resto do arquivo ainda é lido e conferido, até o último pedaço.
    try { for await (const data of unseal(file, password)) if (open && !tar.stdin.write(data)) await Promise.race([new Promise((ok) => { tar.stdin.once("drain", ok); }), closed, tar.ended.catch(() => {})]); } catch (e) { tar.kill(); throw e; }
    if (open) tar.stdin.end();
    const r = await tar.ended; if (r.code !== 0) throw fail("BACKUP_BROKEN", `O conteúdo do backup não abre: ${why(r.err)}`);
    let m; let server; try { m = JSON.parse(await fsp.readFile(path.join(work, "manifesto.json"), "utf8")); server = JSON.parse(await fsp.readFile(path.join(work, "servidor.json"), "utf8")); } catch { throw fail("BACKUP_BROKEN", "O backup está sem as informações do servidor."); }
    if (m.v !== 1 || !Array.isArray(m.migrations)) throw fail("BACKUP_NEWER", "Este backup é de uma versão mais nova do sistema. Atualize o backend (git pull) e tente de novo.");
    const mine = new Set(codeMigrations()); const unknown = m.migrations.filter((x) => !mine.has(x));
    if (unknown.length) throw fail("BACKUP_NEWER", "Este backup é de uma versão mais nova do sistema. Atualize o backend (git pull) e tente de novo.");
    const pending = mine.size - m.migrations.length; if (pending && !fs.existsSync(CLI)) throw fail("BACKUP_TOOL", "Este backup é de uma versão anterior, e falta o sequelize-cli para atualizar o banco. Rode npm install no backend e tente de novo.");
    const key = Buffer.from(String(server.ENCRYPTION_KEY || ""), "base64"); if (key.length !== 32 || KEYS.some((k) => !server[k])) throw fail("BACKUP_BROKEN", "O backup está sem as chaves do servidor antigo.");
    await listOf(path.join(work, "banco.dump"));
    const now = readEnv(envFile); const sameKeys = KEYS.every((k) => now[k] === server[k]);
    const add = Object.keys(server).filter((k) => !KEYS.includes(k) && !LOCAL.test(k) && /^[A-Z][A-Z0-9_]{1,80}$/.test(k) && server[k] && !now[k]).sort();
    return { work, summary: { createdAt: m.createdAt, version: m.version, pg: m.pg, counts: m.counts, files: m.files, packages: !!m.packages, origin: m.origin, migrations: m.migrations.length, pending, sameKeys, addEnv: add } };
  } catch (e) { await discard(work); throw e; }
}
export const discard = (work) => (work && path.basename(work).startsWith(".trabalho-") ? fsp.rm(work, { recursive: true, force: true }).catch(() => {}) : undefined);
/** Sobras de uma queda no meio do trabalho. Só ao iniciar o servidor, quando nada está rodando. */
export async function sweepWork(dir) { for (const n of await fsp.readdir(dir).catch(() => [])) if (/^\.(trabalho|envio)-/.test(n) || n.endsWith(".parcial")) await fsp.rm(path.join(dir, n), { recursive: true, force: true }).catch(() => {}); }

/** Esvazia o esquema sem precisar ser dono dele nem poder criar bancos. Fica dentro da mesma transação do que entra. */
const CLEAN = `SET lock_timeout = '60s';
SET client_min_messages = warning;
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND usename = current_user;
DO $limpa$ DECLARE r record; BEGIN
  FOR r IN SELECT format('DROP %s IF EXISTS %I.%I CASCADE', CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END, n.nspname, c.relname) AS q
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','S','f') AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
    ORDER BY CASE c.relkind WHEN 'v' THEN 0 WHEN 'm' THEN 0 WHEN 'S' THEN 2 ELSE 1 END LOOP EXECUTE r.q; END LOOP;
  FOR r IN SELECT format('DROP %s IF EXISTS %s CASCADE', CASE p.prokind WHEN 'p' THEN 'PROCEDURE' WHEN 'a' THEN 'AGGREGATE' ELSE 'FUNCTION' END, p.oid::regprocedure) AS q
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e') LOOP EXECUTE r.q; END LOOP;
  FOR r IN SELECT format('DROP %s IF EXISTS %I.%I CASCADE', CASE t.typtype WHEN 'd' THEN 'DOMAIN' ELSE 'TYPE' END, n.nspname, t.typname) AS q
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' AND t.typtype IN ('e','d','r') AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e') LOOP EXECUTE r.q; END LOOP;
END $limpa$;
SET search_path = public;
`;
const APP = "deltatv-restauracao"; const MARK = "superadmin.backup.restored";
/**
 * Ao iniciar, se a restauração `mark` não terminou: derruba o que sobrou dela e diz se o banco já tinha sido trocado. A marca é gravada na mesma
 * transação da troca, então a resposta é certa mesmo que a VPS tenha sido desligada no meio.
 */
export const wasSwapped = (databaseUrl, mark) => withDb(databaseUrl, async (c) => {
  await c.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND usename = current_user AND application_name = $1 AND pid <> pg_backend_pid()", [APP]);
  for (let i = 0; i < 50 && (await c.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1", [APP])).rows.length; i += 1) await new Promise((ok) => setTimeout(ok, 100));
  return (await c.query("SELECT value->>'id' AS id FROM platform_settings WHERE key = $1", [MARK])).rows[0]?.id === mark;
});
/** Troca o banco inteiro pelo conteúdo de `dump`, numa transação. Erro em qualquer linha desfaz tudo. */
async function swapDatabase({ databaseUrl, dump, work, migrations, mark = "" }) {
  const env = { ...pgEnv(databaseUrl), PGAPPNAME: APP }; const index = path.join(work, "indice.txt"); const body = path.join(work, "banco.sql"); const top = path.join(work, "antes.sql"); const end = path.join(work, "depois.sql");
  // O esquema public e as extensões já existem aqui: recriar daria erro.
  await fsp.writeFile(index, (await listOf(dump)).split("\n").filter((l) => !/^\d+; \d+ \d+ (SCHEMA - public|COMMENT - SCHEMA public|ACL - SCHEMA public|EXTENSION - |COMMENT - EXTENSION )/.test(l)).join("\n"));
  const r = await run("pg_restore", ["--no-owner", "--no-privileges", `--use-list=${index}`, `--file=${body}`, dump], { env }); if (r.code !== 0) throw fail("RESTORE_DATABASE", `A cópia do banco não pôde ser lida: ${why(r.err)}`);
  const major = await withDb(databaseUrl, async (c) => Math.floor(Number((await c.query("SHOW server_version_num")).rows[0].server_version_num) / 10000));
  await fsp.writeFile(top, CLEAN);
  // Prova final, ainda dentro da transação: se as migrations não baterem com as do backup, nada é trocado.
  await fsp.writeFile(end, `DO $prova$ BEGIN IF (SELECT count(*) FROM public."SequelizeMeta") <> ${Number(migrations)} THEN RAISE EXCEPTION 'o banco restaurado veio incompleto'; END IF; END $prova$;\n${/^[a-f0-9]{64}$/.test(mark) ? `INSERT INTO public.platform_settings (key, value) VALUES ('${MARK}', '{"id":"${mark}"}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;\n` : ""}`);
  const args = ["--no-psqlrc", "--quiet", "--set=ON_ERROR_STOP=1", "--single-transaction", `--file=${top}`];
  if (major < 17) { const head = Buffer.alloc(4096); const fd = await fsp.open(body, "r+"); const { bytesRead } = await fd.read(head, 0, 4096, 0); const text = head.subarray(0, bytesRead).toString("latin1"); const i = text.indexOf("SET transaction_timeout"); if (i >= 0) await fd.write("--", i); await fd.close(); } // pg_restore 17 num banco mais antigo
  const p = await run("psql", [...args, `--file=${body}`, `--file=${end}`], { env }); await fsp.rm(body, { force: true });
  if (p.code !== 0) throw fail("RESTORE_DATABASE", `O banco não aceitou o backup, e nada foi mudado: ${why(p.err)}`);
}
async function migrate(databaseUrl) {
  const r = await run(process.execPath, [CLI, "db:migrate", "--config", "config/sequelize-cli.cjs", "--migrations-path", "src/db/migrations"], { env: { ...E, DATABASE_URL: databaseUrl } });
  if (r.code !== 0) throw fail("RESTORE_MIGRATE", `O banco do backup não pôde ser atualizado para esta versão: ${why(`${r.out}\n${r.err}`)}`);
}

/** Variáveis com que este processo nasceu, antes de ler o .env. */
const fixedOutside = async () => Object.fromEntries((await fsp.readFile("/proc/self/environ", "utf8").catch(() => "")).split("\0").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const quote = (v) => (/^[\w@%+=:,./-]*$/.test(v) ? v : !v.includes("'") && !v.includes("\n") ? `'${v}'` : !v.includes("`") ? `\`${v}\`` : null);
/** Novo texto do .env: troca ou acrescenta `values`, sem tocar no resto nem nos comentários. */
export function mergeEnv(text, values) {
  let out = text; const late = [];
  for (const [k, v] of Object.entries(values)) {
    const q = quote(String(v)); if (q === null) throw fail("RESTORE_ENV", `Não consigo escrever ${k} no .env. Copie à mão.`);
    const line = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${k}[ \\t]*=.*$`, "gm"); let used = false;
    if (line.test(out)) out = out.replace(line, () => { if (used) return ""; used = true; return `${k}=${q}`; }); else late.push(`${k}=${q}`);
  }
  if (late.length) out = `${out.replace(/\n*$/, "\n")}\n# Vieram do backup restaurado\n${late.join("\n")}\n`;
  const back = dotenv.parse(out); for (const [k, v] of Object.entries(values)) if (back[k] !== String(v)) throw fail("RESTORE_ENV", `Não consigo escrever ${k} no .env. Copie à mão.`);
  return out;
}

/**
 * Restaura o que openBackup() abriu. `stop`: para o sistema logo antes de mexer no banco. `test`: servidor de teste, sem automações.
 * Se falhar depois da troca do banco, o banco de antes volta. Devolve o que foi feito.
 */
export async function applyBackup({ work, databaseUrl, test = false, mark = "", envFile = ENV_FILE, stop = async () => {}, onStep = () => {} }) {
  const m = JSON.parse(await fsp.readFile(path.join(work, "manifesto.json"), "utf8")); const server = JSON.parse(await fsp.readFile(path.join(work, "servidor.json"), "utf8"));
  envFile = await fsp.realpath(envFile).catch(() => envFile); // .env que é um atalho: troca o arquivo de verdade, e não o atalho
  const text = await fsp.readFile(envFile, "utf8").catch(() => ""); const now = dotenv.parse(text);
  const values = Object.fromEntries([...KEYS.filter((k) => now[k] !== server[k]), ...Object.keys(server).filter((k) => !KEYS.includes(k) && !LOCAL.test(k) && /^[A-Z][A-Z0-9_]{1,80}$/.test(k) && server[k] && !now[k])].map((k) => [k, server[k]]));
  if (test) values.ENABLE_SCHEDULER = "false"; else if (now.ENABLE_SCHEDULER === "false") values.ENABLE_SCHEDULER = "true";
  // Chave definida no PM2 (ou no shell) vence o .env: o sistema voltaria com a chave errada. Melhor recusar antes de mexer em qualquer coisa.
  const outside = await fixedOutside(); const clash = Object.keys(values).filter((k) => [...KEYS, "ENABLE_SCHEDULER"].includes(k) && outside[k] !== undefined && outside[k] !== values[k]);
  if (clash.length) throw fail("RESTORE_ENV", `${clash.join(", ")} está definido fora do .env (no PM2 ou no sistema). Tire de lá, reinicie o backend e tente de novo.`);
  const next = Object.keys(values).length ? mergeEnv(text, values) : null; const nextFile = `${envFile}.novo`;
  if (next !== null) { try { await fsp.writeFile(nextFile, next, { mode: 0o600 }); } catch { throw fail("RESTORE_ENV", "O sistema não tem permissão para alterar o .env desta VPS. Ajuste o dono da pasta do backend e tente de novo."); } }
  const before = path.join(work, "antes.dump"); let swapped = false; const undo = async () => { await swapDatabase({ databaseUrl, dump: before, work, migrations: beforeCount }); };
  let beforeCount = 0;
  try {
    onStep("Guardando como está agora"); beforeCount = await withDb(databaseUrl, async (c) => Number((await c.query(`SELECT count(*) AS n FROM "SequelizeMeta"`)).rows[0].n)); await dumpTo(databaseUrl, before);
    await stop(); onStep("Restaurando o banco de dados"); await swapDatabase({ databaseUrl, dump: path.join(work, "banco.dump"), work, migrations: m.migrations.length, mark }); swapped = true;
    if (codeMigrations().length > m.migrations.length) { onStep("Atualizando o banco para esta versão"); await migrate(databaseUrl); }
    if (next !== null) { onStep("Ajustando as chaves do servidor"); if (text) await fsp.writeFile(`${envFile}.antes-da-restauracao`, text, { mode: 0o600 }); await fsp.rename(nextFile, envFile); }
    // Daqui em diante o sistema já funciona: imagem que não couber ou não puder ser gravada vira aviso, e não desfaz o resto.
    onStep("Devolvendo as imagens e os arquivos"); let files = 0; let filesError = "";
    try {
      for (const [id, f] of Object.entries(FOLDERS)) {
        const from = path.join(work, "arquivos", id); if (!(await fsp.lstat(from).catch(() => null))?.isDirectory()) continue; const list = await filesIn(from); if (!list.length) continue; const to = f.dir();
        for (const x of list) { const target = path.join(to, x.name); await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o750 }); if (await fsp.copyFile(path.join(from, x.name), target, fs.constants.COPYFILE_EXCL).then(() => true, (e) => { if (e.code === "EEXIST") return false; throw e; })) files += 1; }
      }
    } catch (e) { filesError = e.code === "EACCES" ? "sem permissão para gravar nas pastas de imagens" : e.code === "ENOSPC" ? "o disco encheu" : e.message; }
    return { files, filesError, env: Object.keys(values).sort(), counts: m.counts, createdAt: m.createdAt, packages: !!m.packages };
  } catch (e) {
    await fsp.rm(nextFile, { force: true }).catch(() => {});
    if (!swapped) throw e;
    onStep("Algo falhou: voltando ao que era antes");
    try { await undo(); } catch (e2) {
      const kept = path.join(path.dirname(work), "banco-de-antes.dump"); await fsp.copyFile(before, kept).catch(() => {}); await fsp.chmod(kept, 0o600).catch(() => {});
      throw fail("RESTORE_STUCK", `A restauração falhou (${e.message}) e o banco de antes não voltou sozinho (${e2.message}). A cópia dele está em ${kept}.`);
    }
    throw fail(e.code || "RESTORE_FAILED", `${e.message.replace(/\.?$/, ".")} O servidor voltou ao que era antes.`);
  }
}
export const randomId = () => crypto.randomBytes(16).toString("hex");
