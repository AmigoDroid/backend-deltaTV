#!/usr/bin/env node
/**
 * Restaura um .dtvbackup sem o painel: para quando não dá para entrar nele. Faz o mesmo que Backup → Restaurar, no painel do admin.
 *   pm2 stop DeltaTV-Server
 *   npm run backup:restaurar -- /caminho/arquivo.dtvbackup          (ou com --teste, para um servidor de teste sem automações)
 *   pm2 start DeltaTV-Server
 */
import "dotenv/config";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import readline from "node:readline";
import { applyBackup, createBackup, discard, KEYS, openBackup } from "../src/modules/backup/backup.core.js";

const args = process.argv.slice(2); const test = args.includes("--teste"); const file = args.find((a) => !a.startsWith("--")); const dir = path.resolve(process.env.BACKUP_DIR || path.join(os.homedir(), "backups-deltatv"));
const stop = (m) => { console.error(`\nNÃO RESTAURADO: ${m}`); process.exit(1); };
if (!file) stop("diga qual é o arquivo. Ex.: npm run backup:restaurar -- /root/deltatv-2027-01-01-04-07-00-auto.dtvbackup"); if (!process.env.DATABASE_URL) stop("falta DATABASE_URL no .env.");
if (!fs.existsSync(path.resolve(file))) stop(`não achei o arquivo ${path.resolve(file)}`);
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY }); const lines = []; const waiting = []; rl.on("line", (l) => (waiting.length ? waiting.shift()(l) : lines.push(l)));
const ask = (q, hidden = false) => new Promise((ok) => { process.stdout.write(q); rl._writeToOutput = (t) => { if (!hidden) process.stdout.write(t); }; const done = (v) => { if (hidden) process.stdout.write("\n"); ok(v); }; if (lines.length) done(lines.shift()); else waiting.push(done); });
let work = "";
try {
  const password = await ask("Senha do backup: ", true); console.log("Conferindo o arquivo…"); const r = await openBackup({ file: path.resolve(file), password, dir }); work = r.work; const s = r.summary;
  console.log(`\nBackup de ${new Date(s.createdAt).toLocaleString("pt-BR", { timeZone: "America/Fortaleza" })}, versão ${s.version}\n  ${s.counts.revendas} revendas, ${s.counts.clientes} clientes, ${s.counts.tvs} TVs, ${s.counts.licencas} licenças\n\nTudo que está no banco desta VPS será trocado por isso.`);
  if ((await ask("Digite RESTAURAR para continuar: ")) !== "RESTAURAR") { await discard(work); stop("cancelado, nada mudou."); }
  const stamp = new Date().toLocaleString("sv-SE", { timeZone: "America/Fortaleza" }).replace(/[ :]/g, "-"); const copy = `deltatv-${stamp}-antes.dtvbackup`; console.log("- Guardando uma cópia de como está agora");
  await createBackup({ databaseUrl: process.env.DATABASE_URL, dir, name: copy, password, kind: "antes", keys: Object.fromEntries(KEYS.map((k) => [k, process.env[k] || ""])), includePackages: false });
  const done = await applyBackup({ work, databaseUrl: process.env.DATABASE_URL, test, onStep: (x) => console.log(`- ${x}`) }); await discard(work);
  console.log(`\nRESTAURADO. ${done.files} arquivos devolvidos${done.filesError ? ` (atenção: ${done.filesError})` : ""}.${done.env.length ? `\nMudaram no .env: ${done.env.join(", ")}. O de antes ficou em .env.antes-da-restauracao.` : ""}\nA cópia de antes ficou em ${path.join(dir, copy)}, com esta mesma senha.\nAgora inicie o backend: pm2 start DeltaTV-Server`); process.exit(0);
} catch (e) { await discard(work); stop(e.message); }
