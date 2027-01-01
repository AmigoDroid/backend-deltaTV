/*
 * Manda o backup por e-mail para o superadmin. O anexo é o próprio arquivo, já trancado com a senha do backup (que nunca vai no e-mail).
 * Os provedores limitam o tamanho da mensagem: o que não cabe em um e-mail vai em partes, e a tela de restaurar junta de novo.
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import { Op } from "sequelize";
import { env } from "../../config/env.js";
import { AdminUser } from "../../db/models/index.js";
import { renderMail } from "../mail/mail.render.js";
import { sendMail } from "../mail/mail.transport.js";
import { BackupError, EXT } from "./backup.file.js";

const MB = 1024 * 1024; const PARTS = 20;
const SIZES = [13 * MB, 6 * MB]; // no e-mail o anexo cresce ~37%: 13 MB cabe no limite de 20 MB; 6 MB cabe nos provedores de 10 MB
const fail = (message) => new BackupError("BACKUP_MAIL", message);
const size = (n) => (n >= MB ? `${(n / MB).toFixed(1).replace(".", ",")} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const tooBig = (e) => e?.responseCode === 552 || e?.responseCode === 523 || /(message|size).{0,40}(too (large|big)|exceed|larger|limit)|(too (large|big)|exceed|larger).{0,40}(message|size)/i.test(String(e?.message));
const options = { footer: `${env.mail.brand} · Aviso automático do seu servidor.` };

/** Contas de superadmin ativas com um e-mail que existe fora da VPS. */
export async function mailTargets() {
  const rows = await AdminUser.findAll({ where: { role: "superadmin", status: "active", email: { [Op.ne]: null } }, attributes: ["email"], order: [["createdAt", "ASC"]] });
  return [...new Set(rows.map((r) => r.email.trim().toLowerCase()))].filter((e) => /^[^\s@,;"<>]+@[^\s@,;"<>]+\.[a-z]{2,}$/.test(e) && !/\.(local|localhost|invalid|example|internal)$/.test(e));
}
async function ready() {
  if (!env.mail.configured) throw fail("O envio de e-mail não está configurado neste servidor (SMTP_HOST e MAIL_FROM no .env).");
  const to = await mailTargets(); if (!to.length) throw fail("A conta do superadmin não tem um e-mail válido."); return to;
}
const smtp = (e) => (e instanceof BackupError ? e : fail(`O e-mail não foi enviado: ${String(e.message).replace(/\s+/g, " ").slice(0, 200)}`));

export async function mailBackup(file, { createdAt, onStep = () => {}, sizes = SIZES }) {
  const to = await ready(); const total = (await fsp.stat(file)).size; const base = path.basename(file, EXT); const when = new Date(createdAt).toLocaleString("pt-BR", { timeZone: "America/Fortaleza", dateStyle: "short", timeStyle: "short" });
  const send = async (piece) => {
    const parts = Math.ceil(total / piece); if (parts > PARTS) throw fail(`O backup tem ${size(total)} e ficou grande demais para e-mail. Baixe pelo painel.`); const fd = await fsp.open(file, "r");
    try {
      for (let i = 0; i < parts; i += 1) {
        onStep(parts > 1 ? `Enviando por e-mail, parte ${i + 1} de ${parts}` : "Enviando por e-mail"); const content = Buffer.alloc(Math.min(piece, total - i * piece)); for (let at = 0; at < content.length;) { const { bytesRead } = await fd.read(content, at, content.length - at, i * piece + at); if (!bytesRead) throw fail("O arquivo do backup mudou no meio do envio."); at += bytesRead; }
        const filename = parts > 1 ? `${base}-parte${String(i + 1).padStart(String(parts).length, "0")}de${parts}${EXT}` : base + EXT;
        const body = [`Backup do servidor de ${when}, com ${size(total)}.`, parts > 1 ? `Ele não coube em um e-mail só: esta é a parte ${i + 1} de ${parts}. Guarde todas.` : "", `Para restaurar: painel do admin, Configurações, Backup e restauração, Enviar arquivo de backup.${parts > 1 ? ` Selecione as ${parts} partes juntas.` : ""}`, "O arquivo só abre com a senha do backup, que não vai neste e-mail."].filter(Boolean).join("\n\n");
        await sendMail({ to: to.join(", "), ...renderMail({ subject: `Backup ${env.mail.brand} de ${when}${parts > 1 ? ` (parte ${i + 1} de ${parts})` : ""}`, body }, options), attachments: [{ filename, content, contentType: "application/octet-stream" }] });
      }
      return { to, parts, size: total };
    } finally { await fd.close(); }
  };
  for (const [i, piece] of sizes.entries()) { try { return await send(piece); } catch (e) { if (i === sizes.length - 1 || !tooBig(e)) throw smtp(e); } } return null;
}
/** O backup do dia não saiu: melhor avisar do que a pessoa descobrir quando precisar dele. */
export async function mailFailure(error) {
  const to = await ready(); await sendMail({ to: to.join(", "), ...renderMail({ subject: `O backup ${env.mail.brand} de hoje falhou`, body: `O servidor tentou 3 vezes e não conseguiu fazer o backup de hoje.\n\nMotivo: ${error}\n\nVeja em: painel do admin, Configurações, Backup e restauração.` }, options) }).catch((e) => { throw smtp(e); });
}
