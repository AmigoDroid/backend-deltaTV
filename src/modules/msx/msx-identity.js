/*
 * Identidade de cada TV no MSX: um MAC virtual único e fixo por aparelho.
 *
 * Ordem de confiança:
 *  1. hw: ID do APARELHO vindo do próprio MSX (plugin de interação: hash do MAC real da placa de rede ou do ID do sistema
 *     da TV; sem eles, o ID da instalação do MSX). Cada hw aponta para um único ID de aparelho.
 *  2. o ID guardado no navegador da TV (localStorage ou cookie "dtv_msx_did", que vale para http e https no mesmo host).
 *  3. um ID novo.
 * TV que já tinha ID guardado e passa a mandar o hw: o hw é ligado ao ID que ela já usava (o MAC e a lista não mudam).
 * Não há mais recuperação por IP + navegador: com CGNAT o mesmo IP é dividido por muitas casas.
 */
import { createHash, randomUUID } from "node:crypto";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/models/index.js";

export const COOKIE = "dtv_msx_did";
const ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const HW_RE = /^[A-Za-z0-9_.:-]{6,120}$/;
const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
const q = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });

export const validId = (v) => typeof v === "string" && ID_RE.test(v.trim());
export const validHw = (v) => typeof v === "string" && HW_RE.test(v.trim());

export function cookieId(req) {
  const raw = String(req.headers.cookie || "");
  const m = raw.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  let v = "";
  try { v = m ? decodeURIComponent(m[1]) : ""; } catch { v = ""; }
  return validId(v) ? v : null;
}

export function setIdCookie(res, id) {
  // Sem "Secure": o mesmo cookie vale para http:// e https:// de x.deltatv.com.br (o MSX abre de um jeito ou do outro).
  res.append("Set-Cookie", `${COOKIE}=${encodeURIComponent(id)}; Max-Age=315360000; Path=/; SameSite=Lax`);
}

async function touch(id, { tv, ip, ua, hwKey, hwSource }) {
  await sequelize.query(`INSERT INTO msx_identities (id, fp_hash, ua_hash, tv, last_ip, persistent, hw_id, hw_source)
    VALUES (:id, :fp, :ua, :tv, :ip, true, :hw, :src)
    ON CONFLICT (id) DO UPDATE SET ua_hash = :ua, tv = :tv, last_ip = :ip, persistent = true, last_seen_at = now(),
      hw_id = COALESCE(msx_identities.hw_id, :hw), hw_source = COALESCE(msx_identities.hw_source, :src)`,
  { replacements: { id, fp: sha(`id:${id}`), ua: sha(ua || ""), tv: tv || null, ip: ip || null, hw: hwKey, src: hwSource } });
}

export async function resolveIdentity({ known, hw, hwSource, ip, ua, tv }) {
  const hwKey = hw ? sha(`msx-hw:${hw}`).slice(0, 64) : null;
  const src = ["mac", "sys", "msx"].includes(hwSource) ? hwSource : null;
  if (hwKey) {
    const [row] = await q("SELECT id FROM msx_identities WHERE hw_id = :hw LIMIT 1", { hw: hwKey });
    if (row) { await touch(row.id, { tv, ip, ua, hwKey: null, hwSource: null }); return { deviceId: row.id, source: "hardware" }; }
    // Primeira vez com o hw: liga ao ID que a TV já usava (se ele ainda não for de outro aparelho); senão, ID novo.
    if (known) {
      const [k] = await q("SELECT hw_id FROM msx_identities WHERE id = :id", { id: known });
      if (!k || !k.hw_id) { await touch(known, { tv, ip, ua, hwKey, hwSource: src }); return { deviceId: known, source: "linked" }; }
    }
    const id = randomUUID();
    await touch(id, { tv, ip, ua, hwKey, hwSource: src });
    return { deviceId: id, source: "hardware-new" };
  }
  if (known) { await touch(known, { tv, ip, ua, hwKey: null, hwSource: null }); return { deviceId: known, source: "stored" }; }
  const id = randomUUID();
  await touch(id, { tv, ip, ua, hwKey: null, hwSource: null });
  return { deviceId: id, source: "new" };
}
