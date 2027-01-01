/*
 * O arquivo de backup (.dtvbackup): cifrado com a senha escolhida pelo superadmin e lido aos pedaços, sem carregar na memória.
 *
 *   "DTVBACKUP1\n" | tamanho do cabeçalho (4 bytes) | cabeçalho em JSON, aberto: data, versão e o sal da senha | pedaços
 *   pedaço: último? (1) | tamanho (4) | dados em AES-256-GCM | selo (16)
 *
 * Cada pedaço é conferido antes de ser usado, na ordem certa, e o último é marcado: arquivo trocado, cortado ou com a senha errada nunca é restaurado.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import { promisify } from "node:util";
import { pipeline } from "node:stream/promises";

const scrypt = promisify(crypto.scrypt);
const MAGIC = Buffer.from("DTVBACKUP1\n"); const CHUNK = 1024 * 1024; const TAG = 16; const HEAD = 5;
const KDF = { N: 2 ** 16, r: 8, p: 1 };
export const EXT = ".dtvbackup";
export class BackupError extends Error { constructor(code, message) { super(message); this.code = code; } }
const broken = () => new BackupError("BACKUP_BROKEN", "O arquivo está incompleto ou foi alterado. Use outra cópia.");

const keyOf = (password, h) => scrypt(String(password).normalize("NFKC"), Buffer.from(h.salt, "base64"), 32, { N: h.N, r: h.r, p: h.p, maxmem: 256 * 1024 * 1024 });
const ivOf = (prefix, n) => { const iv = Buffer.alloc(12); prefix.copy(iv, 0, 0, 4); iv.writeBigUInt64BE(BigInt(n), 4); return iv; };

/** Cifra o que vier de `source` e grava em `file`. `info`: dados abertos do cabeçalho, sem nada secreto. */
export async function seal(source, file, password, info = {}) {
  const header = { ...info, ...KDF, salt: crypto.randomBytes(16).toString("base64"), iv: crypto.randomBytes(4).toString("base64") };
  const json = Buffer.from(JSON.stringify(header)); const size = Buffer.alloc(4); size.writeUInt32BE(json.length);
  const top = Buffer.concat([MAGIC, size, json]); const seen = crypto.createHash("sha256").update(top).digest();
  const key = await keyOf(password, header); const prefix = Buffer.from(header.iv, "base64"); let n = 0;
  const box = (data, last) => {
    const head = Buffer.alloc(HEAD); head[0] = last ? 1 : 0; head.writeUInt32BE(data.length, 1);
    const c = crypto.createCipheriv("aes-256-gcm", key, ivOf(prefix, n)); n += 1; c.setAAD(Buffer.concat([seen, head]));
    return Buffer.concat([head, c.update(data), c.final(), c.getAuthTag()]);
  };
  await pipeline(source, async function* (src) {
    yield top; let held = [];  let have = 0;
    for await (const part of src) {
      held.push(part); have += part.length;
      if (have < CHUNK) continue;
      let all = Buffer.concat(held);
      while (all.length >= CHUNK) { yield box(all.subarray(0, CHUNK), false); all = all.subarray(CHUNK); }
      held = [all]; have = all.length;
    }
    yield box(Buffer.concat(held), true);
  }, fs.createWriteStream(file, { flags: "wx", mode: 0o600 }));
}

/** Cabeçalho aberto de um arquivo, ou erro se não for um backup do DeltaTV. */
export async function headerOf(file) {
  const fd = await fsp.open(file, "r");
  try {
    const first = Buffer.alloc(MAGIC.length + 4); const { bytesRead } = await fd.read(first, 0, first.length, 0);
    if (bytesRead < first.length || !first.subarray(0, MAGIC.length).equals(MAGIC)) throw new BackupError("BACKUP_FORMAT", "Este arquivo não é um backup do DeltaTV (.dtvbackup).");
    const size = first.readUInt32BE(MAGIC.length); if (size < 2 || size > 8192) throw broken();
    const json = Buffer.alloc(size); if ((await fd.read(json, 0, size, first.length)).bytesRead < size) throw broken();
    let h; try { h = JSON.parse(json.toString()); } catch { throw broken(); }
    // Os números do cabeçalho vêm de fora: limite, para um arquivo falso não esgotar a memória.
    if (!(h.N >= 2 ** 14 && h.N <= 2 ** 17 && Number.isInteger(Math.log2(h.N)) && h.r === 8 && h.p === 1) || typeof h.salt !== "string" || typeof h.iv !== "string") throw broken();
    return { header: h, start: first.length + size, seen: crypto.createHash("sha256").update(first).update(json).digest() };
  } finally { await fd.close(); }
}

/** Conteúdo aberto, aos pedaços já conferidos. */
export async function* unseal(file, password) {
  const { header, start, seen } = await headerOf(file); const key = await keyOf(password, header); const prefix = Buffer.from(header.iv, "base64");
  let buf = Buffer.alloc(0); let n = 0; let done = false;
  for await (const part of fs.createReadStream(file, { start, highWaterMark: CHUNK })) {
    if (done) throw broken();
    buf = buf.length ? Buffer.concat([buf, part]) : part;
    while (buf.length >= HEAD) {
      const size = buf.readUInt32BE(1); if (size > CHUNK || buf[0] > 1) throw n ? broken() : new BackupError("BACKUP_BROKEN", "O arquivo foi alterado. Use outra cópia.");
      const whole = HEAD + size + TAG; if (buf.length < whole) break;
      if (done) throw broken();
      const d = crypto.createDecipheriv("aes-256-gcm", key, ivOf(prefix, n)); d.setAAD(Buffer.concat([seen, buf.subarray(0, HEAD)])); d.setAuthTag(buf.subarray(whole - TAG, whole));
      let data; try { data = Buffer.concat([d.update(buf.subarray(HEAD, HEAD + size)), d.final()]); }
      catch { throw n ? broken() : new BackupError("BACKUP_PASSWORD", "Senha do backup errada."); }
      done = buf[0] === 1; n += 1; buf = buf.subarray(whole); yield data;
      if (done && buf.length) throw broken();
    }
  }
  if (!done) throw broken();
}
