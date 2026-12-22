/*
 * Identidade estável de cada TV no MSX (um MAC virtual único por aparelho).
 *
 * O ID do aparelho vem, nesta ordem:
 *  1. do próprio navegador da TV (localStorage ou cookie "dtv_msx_did", que vale para http e https no mesmo host);
 *  2. se a TV voltou sem nada guardado: da "impressão" dela (IP público + navegador + tela + fuso + idioma + marca),
 *     só entre as TVs que já apareceram sem guardar nada (persistent=false) e que não estão conectadas agora;
 *  3. senão, um ID novo.
 * O servidor também grava o cookie, para a TV que bloqueia cookie por JavaScript.
 */
import { createHash, randomUUID } from "node:crypto";
import { QueryTypes } from "sequelize";
import { sequelize, Device } from "../../db/models/index.js";
import { isDeviceConnected } from "../../realtime/device-channel.js";

export const COOKIE = "dtv_msx_did";
const ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const RECOVER_DAYS = 120;
const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
const q = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });

export const validId = (v) => typeof v === "string" && ID_RE.test(v.trim());

export function cookieId(req) {
  const raw = String(req.headers.cookie || "");
  const m = raw.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  const v = m ? decodeURIComponent(m[1]) : "";
  return validId(v) ? v : null;
}

export function setIdCookie(res, id) {
  // Sem "Secure": o mesmo cookie vale para http:// e https:// de x.deltatv.com.br (o MSX abre de um jeito ou do outro).
  res.append("Set-Cookie", `${COOKIE}=${encodeURIComponent(id)}; Max-Age=315360000; Path=/; SameSite=Lax`);
}

function fingerprint({ ip, ua, fp = {}, tv }) {
  const parts = [ip || "", ua || "", String(fp.screen || "").slice(0, 20), String(fp.tz || "").slice(0, 60), String(fp.lang || "").slice(0, 20), tv || "web"];
  return sha(parts.join("|"));
}

/** Resolve o ID desta TV. `macOf(id)` devolve o MAC virtual que o ID gera (para checar se a TV gêmea está online). */
export async function resolveIdentity({ known, ip, ua, fp, tv, macOf }) {
  const fpHash = fingerprint({ ip, ua, fp, tv });
  const uaHash = sha(ua || "");
  if (known) {
    // A TV guardou o ID: ela é "persistente" e nunca entra na recuperação por impressão.
    await sequelize.query(`INSERT INTO msx_identities (id, fp_hash, ua_hash, tv, last_ip, persistent)
      VALUES (:id, :fp, :ua, :tv, :ip, true)
      ON CONFLICT (id) DO UPDATE SET fp_hash = :fp, ua_hash = :ua, tv = :tv, last_ip = :ip, persistent = true, last_seen_at = now()`,
    { replacements: { id: known, fp: fpHash, ua: uaHash, tv: tv || null, ip: ip || null } });
    return { deviceId: known, source: "stored" };
  }
  const rows = await q(`SELECT id FROM msx_identities WHERE fp_hash = :fp AND persistent = false
    AND last_seen_at > now() - interval '${RECOVER_DAYS} days' ORDER BY last_seen_at DESC LIMIT 5`, { fp: fpHash });
  for (const r of rows) {
    const device = await Device.findOne({ where: { mac: macOf(r.id) }, attributes: ["id"] });
    if (device && isDeviceConnected(device.id)) continue; // outra TV igual, ligada agora: não é esta
    await sequelize.query("UPDATE msx_identities SET last_seen_at = now(), last_ip = :ip WHERE id = :id", { replacements: { id: r.id, ip: ip || null } });
    return { deviceId: r.id, source: "recovered" };
  }
  const id = randomUUID();
  await sequelize.query(`INSERT INTO msx_identities (id, fp_hash, ua_hash, tv, last_ip, persistent) VALUES (:id, :fp, :ua, :tv, :ip, false)`,
    { replacements: { id, fp: fpHash, ua: uaHash, tv: tv || null, ip: ip || null } });
  return { deviceId: id, source: "new" };
}
