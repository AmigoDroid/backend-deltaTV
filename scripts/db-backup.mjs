#!/usr/bin/env node
/**
 * Backup completo do banco, conferido no fim. Uso: npm run db:backup
 * Salva em ~/backups-deltatv (só o dono lê) e guarda os 7 mais novos. Não mostra a senha do banco.
 * Para restaurar em um banco NOVO e vazio: pg_restore --no-owner -d "postgres://..." arquivo.dump
 */
import "dotenv/config";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const KEEP = 7;
const url = process.env.DATABASE_URL;
const stop = (m) => { console.error(`BACKUP NÃO FEITO: ${m}`); process.exit(1); };
if (!url) stop("falta DATABASE_URL no .env.");
let u; try { u = new URL(url); } catch { stop("DATABASE_URL do .env não é um endereço válido."); }
const dir = path.join(os.homedir(), "backups-deltatv");
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const file = path.join(dir, `deltatv-${new Date().toLocaleString("sv-SE", { timeZone: "America/Fortaleza" }).replace(/[: ]/g, "-")}.dump`), part = `${file}.parcial`;
// Pelo ambiente, e não na linha de comando: assim a senha não aparece na lista de processos.
const env = { ...process.env, PGHOST: decodeURIComponent(u.searchParams.get("host") || u.hostname), PGPORT: u.port || "5432", PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: decodeURIComponent(u.pathname.slice(1)),
  ...(u.searchParams.get("sslmode") && { PGSSLMODE: u.searchParams.get("sslmode") }) };
const run = (cmd, args) => spawnSync(cmd, args, { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const fail = (m) => { fs.rmSync(part, { force: true }); stop(m); };

process.umask(0o077);
const dump = run("pg_dump", ["--format=custom", "--no-owner", `--file=${part}`]);
if (dump.error) fail(dump.error.code === "ENOENT" ? "o programa pg_dump não está instalado." : dump.error.message);
if (dump.status !== 0) fail(dump.stderr.trim());
// Confere se o arquivo abre e se tem os dados das tabelas.
const list = run("pg_restore", ["--list", part]);
const tables = (list.stdout?.match(/ TABLE DATA /g) || []).length;
if (list.status !== 0 || !tables) fail("o arquivo saiu incompleto.");
fs.renameSync(part, file);
const all = fs.readdirSync(dir).filter((f) => /^deltatv-[\d-]+\.dump$/.test(f)).sort();
for (const old of all.slice(0, -KEEP)) fs.rmSync(path.join(dir, old));
console.log(`BACKUP OK: ${file}\n${(fs.statSync(file).size / 1048576).toFixed(1)} MB, ${tables} tabelas. Guarde uma cópia fora da VPS.`);
