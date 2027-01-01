/* Divide o backup para caber no e-mail ou no envio ao Drive. A tela de restaurar junta as partes pelo nome do arquivo. */
import { promises as fsp } from "node:fs";
import path from "node:path";
import { BackupError, EXT } from "./backup.file.js";

const MB = 1024 * 1024;
export const fmtSize = (n) => (n >= MB ? `${(n / MB).toFixed(1).replace(".", ",")} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Chama `sendOne` para cada parte. `sizes`: do maior para o menor; só passa para o próximo se `tooBig(erro)` disser que o problema foi o tamanho. */
export async function sendParts(file, { sizes, tooBig, sendOne, max = 20 }) {
  const total = (await fsp.stat(file)).size; const base = path.basename(file, EXT);
  const run = async (piece) => {
    const parts = Math.ceil(total / piece); if (parts > max) throw new BackupError("BACKUP_TOO_BIG", `O backup tem ${fmtSize(total)} e ficou grande demais para este envio. Baixe pelo painel.`);
    const fd = await fsp.open(file, "r");
    try {
      for (let i = 0; i < parts; i += 1) {
        const content = Buffer.alloc(Math.min(piece, total - i * piece));
        for (let at = 0; at < content.length;) { const { bytesRead } = await fd.read(content, at, content.length - at, i * piece + at); if (!bytesRead) throw new BackupError("BACKUP_CHANGED", "O arquivo do backup mudou no meio do envio."); at += bytesRead; }
        await sendOne({ content, base, number: i + 1, parts, total, name: parts > 1 ? `${base}-parte${String(i + 1).padStart(String(parts).length, "0")}de${parts}${EXT}` : base + EXT });
      }
      return { parts, size: total };
    } finally { await fd.close(); }
  };
  for (const [i, piece] of sizes.entries()) { try { return await run(piece); } catch (e) { if (i === sizes.length - 1 || e.code === "BACKUP_TOO_BIG" || !tooBig(e)) throw e; } } return null;
}
