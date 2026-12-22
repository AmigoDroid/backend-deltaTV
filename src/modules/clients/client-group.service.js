import { QueryTypes } from "sequelize";
import { sequelize, ResellerClient, Partner } from "../../db/models/index.js";
import { AppError, notFound } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { normalizeMac } from "../../shared/mac.js";
import { broadcastExpiryForClient } from "./expiry-notice.service.js";
import { resolveCommercialDeviceId } from "./device-link.service.js";

/**
 * Cliente com vários aparelhos. Cada aparelho é uma linha de reseller_clients (por MAC); os aparelhos do mesmo cliente
 * têm o mesmo group_id (= id da linha principal). Os dados do cliente (nome, telefone, valor, vencimento, teste…) ficam
 * iguais em todas as linhas: o gatilho do banco copia qualquer mudança para o grupo inteiro.
 * ISOLAMENTO: tudo filtra pelo partnerId do token.
 */
const SHARED = ["name", "phone", "address", "notes", "price_cents", "due_date", "is_trial", "trial_ends_at", "trial_converted_at",
  "trial_notified_at", "renew_reminded_for"];
const COPY = SHARED.map((c) => `${c} = main.${c}`).join(", ");

const q = (sql, replacements, transaction) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });
const run = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction });
const fail = (code, message, status = 409) => new AppError(status, code, message);

/** Linha principal (onde ficam os dados do cliente) de um cadastro qualquer do grupo. */
async function mainOf(partnerId, id, transaction) {
  const [c] = await q(`SELECT c.id, COALESCE(c.group_id, c.id) AS main FROM reseller_clients c WHERE c.id = :id AND c.partner_id = :partnerId`,
    { id, partnerId }, transaction);
  if (!c) throw notFound("Cliente");
  return c.main;
}

async function macsOf(partnerId, main, transaction) {
  return (await q(`SELECT trim(mac) AS mac FROM reseller_clients WHERE partner_id = :partnerId AND (id = :main OR group_id = :main)`,
    { partnerId, main }, transaction)).map((r) => r.mac);
}

/** Põe as linhas `ids` no grupo de `main`, copiando os dados do cliente principal. */
async function joinRows(partnerId, main, ids, transaction) {
  await run(`UPDATE reseller_clients SET group_id = :main WHERE id = :main AND partner_id = :partnerId`, { main, partnerId }, transaction);
  if (!ids.length) return;
  // UPDATE … FROM main: o gatilho vê os dados do principal e não muda nada nele
  await run(`UPDATE reseller_clients m SET group_id = :main, ${COPY}, updated_at = now()
      FROM reseller_clients main WHERE main.id = :main AND main.partner_id = :partnerId AND m.partner_id = :partnerId AND m.id IN (:ids)`,
  { main, partnerId, ids }, transaction);
}

/**
 * Vincula mais um aparelho (MAC) ao cliente. O MAC sem cadastro ganha um com os dados do cliente; o MAC que já é um
 * cadastro sozinho entra no cliente (os dados dele dão lugar aos do cliente). MAC de OUTRO cliente com vários
 * aparelhos não é tomado: separe primeiro (evita juntar clientes por engano).
 */
export async function linkDevice({ partnerId, clientId, mac: rawMac, actor }) {
  const mac = normalizeMac(rawMac);
  if (!mac) throw fail("VALIDATION_ERROR", "MAC inválido.", 422);
  const out = await sequelize.transaction(async (transaction) => {
    const main = await mainOf(partnerId, clientId, transaction);
    const [existing] = await q(`SELECT id, COALESCE(group_id, id) AS grp,
        (SELECT count(*)::int FROM reseller_clients g WHERE g.partner_id = :partnerId AND g.group_id = c.group_id) AS size
        FROM reseller_clients c WHERE c.partner_id = :partnerId AND c.mac = :mac`, { partnerId, mac }, transaction);
    if (existing) {
      if (existing.grp === main) return { id: existing.id, already: true };
      if (existing.size > 1) throw fail("DEVICE_IN_OTHER_CLIENT", "Esta TV já faz parte de outro cliente com vários aparelhos. Use \"Juntar cadastros\" ou tire a TV do outro cliente antes.");
      await joinRows(partnerId, main, [existing.id], transaction);
      return { id: existing.id };
    }
    const panel = await Partner.findByPk(partnerId, { attributes: ["panelPlan", "deviceLimit"], transaction });
    if (panel?.panelPlan === "trial" && (await ResellerClient.count({ where: { partnerId }, transaction })) >= panel.deviceLimit)
      throw fail("TRIAL_CLIENT_LIMIT", `A revenda em teste permite até ${panel.deviceLimit} aparelhos. Renove o painel para liberar.`);
    const deviceId = await resolveCommercialDeviceId(partnerId, mac);
    const [row] = await q(`INSERT INTO reseller_clients (id, partner_id, mac, device_id, group_id, ${SHARED.join(", ")}, created_at, updated_at)
        SELECT gen_random_uuid(), :partnerId, :mac, :deviceId, :main, ${SHARED.map((c) => `main.${c}`).join(", ")}, now(), now()
          FROM reseller_clients main WHERE main.id = :main AND main.partner_id = :partnerId RETURNING id`,
    { partnerId, mac, deviceId: deviceId ?? null, main }, transaction);
    await joinRows(partnerId, main, [], transaction);
    return { id: row.id, created: true };
  });
  await audit({ actor, action: "client.device.link", entityType: "reseller_client", entityId: clientId, metadata: { mac, partnerId } });
  broadcastExpiryForClient(partnerId, mac);
  return out;
}

/**
 * Tira um aparelho do cliente: apaga só o cadastro desse MAC (a TV continua ativada e volta como "TV sem cadastro").
 * Se era o principal, outro aparelho vira o principal. Sobrando 1 aparelho, ele volta a ser um cliente comum.
 */
export async function unlinkDevice({ partnerId, id, actor }) {
  const mac = await sequelize.transaction(async (transaction) => {
    const [c] = await q(`SELECT id, trim(mac) AS mac, group_id FROM reseller_clients WHERE id = :id AND partner_id = :partnerId`, { id, partnerId }, transaction);
    if (!c) throw notFound("Aparelho");
    if (!c.group_id) throw fail("NOT_GROUPED", "Este cliente só tem um aparelho. Para apagar o cadastro use Excluir.");
    const rest = await q(`SELECT id FROM reseller_clients WHERE partner_id = :partnerId AND group_id = :g AND id <> :id ORDER BY created_at`,
      { partnerId, g: c.group_id, id }, transaction);
    await run(`DELETE FROM reseller_clients WHERE id = :id AND partner_id = :partnerId`, { id, partnerId }, transaction);
    if (rest.length) {
      const main = c.group_id === id ? rest[0].id : c.group_id;
      if (rest.length === 1) await run(`UPDATE reseller_clients SET group_id = NULL WHERE id = :one AND partner_id = :partnerId`, { one: rest[0].id, partnerId }, transaction);
      else if (main !== c.group_id) await run(`UPDATE reseller_clients SET group_id = :main WHERE partner_id = :partnerId AND group_id = :old`,
        { main, old: c.group_id, partnerId }, transaction);
    }
    return c.mac;
  });
  await audit({ actor, action: "client.device.unlink", entityType: "reseller_client", entityId: id, metadata: { mac, partnerId } });
  broadcastExpiryForClient(partnerId, mac);
  return { ok: true };
}

/**
 * Junta cadastros repetidos num cliente só. `keepId` é o cadastro cujos dados ficam (nome, telefone, valor, vencimento);
 * todos os aparelhos dos outros cadastros passam para ele.
 */
export async function mergeClients({ partnerId, keepId, ids, actor }) {
  const others = [...new Set(ids)].filter((x) => x !== keepId);
  if (!others.length) throw fail("VALIDATION_ERROR", "Escolha pelo menos dois cadastros para juntar.", 422);
  const macs = await sequelize.transaction(async (transaction) => {
    const main = await mainOf(partnerId, keepId, transaction);
    const groups = new Set();
    for (const id of others) groups.add(await mainOf(partnerId, id, transaction));
    groups.delete(main);
    if (!groups.size) return [];
    const rows = await q(`SELECT id FROM reseller_clients WHERE partner_id = :partnerId AND (id IN (:g) OR group_id IN (:g))`,
      { partnerId, g: [...groups] }, transaction);
    await joinRows(partnerId, main, rows.map((r) => r.id), transaction);
    return macsOf(partnerId, main, transaction);
  });
  await audit({ actor, action: "client.merge", entityType: "reseller_client", entityId: keepId, metadata: { merged: others.length, partnerId } });
  for (const mac of macs) broadcastExpiryForClient(partnerId, mac);
  return { id: keepId, devices: macs.length };
}

/**
 * Cadastros que parecem o mesmo cliente: mesmo telefone (últimos 8 dígitos) ou mesmo nome. Cada sugestão traz os
 * cadastros (um por cliente; vários aparelhos contam como um) para a revenda conferir e juntar.
 */
export async function duplicates(partnerId) {
  const rows = await q(`WITH base AS (
      SELECT c.id, c.name, c.phone, to_char(c.due_date, 'YYYY-MM-DD') AS "dueDate", c.price_cents AS "priceCents", c.is_trial AS "isTrial",
             right(regexp_replace(COALESCE(c.phone, ''), '\\D', '', 'g'), 8) AS ph,
             lower(regexp_replace(trim(c.name), '\\s+', ' ', 'g')) AS nm,
             (SELECT array_agg(trim(m.mac) ORDER BY m.created_at) FROM reseller_clients m
               WHERE m.partner_id = c.partner_id AND (m.id = c.id OR (c.group_id IS NOT NULL AND m.group_id = c.group_id))) AS macs
        FROM reseller_clients c WHERE c.partner_id = :partnerId AND (c.group_id IS NULL OR c.group_id = c.id))
    SELECT b.*, regexp_replace(COALESCE(b.phone, ''), '\\D', '', 'g') AS digits, 'n:' || b.nm AS kn FROM base b`, { partnerId });
  // telefone: DDD + 8 últimos dígitos (com ou sem o 9 e o +55); sem DDD, só os 8 últimos
  for (const r of rows) {
    let d = r.digits || "";
    if (d.length >= 12 && d.startsWith("55")) d = d.slice(2);
    r.kp = d.length >= 10 ? `p:${d.slice(0, 2)}${d.slice(-8)}` : d.length === 8 || d.length === 9 ? `p:${d.slice(-8)}` : null;
  }
  // agrupa por telefone e por nome; uma sugestão por conjunto de cadastros
  const by = new Map();
  for (const r of rows) for (const k of [r.kp, r.kn]) {
    if (!k || k === "n:" || /^n:(cliente|teste|tv|sem nome)\b/.test(k)) continue;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(r);
  }
  const seen = new Set();
  const out = [];
  for (const [key, list] of by) {
    if (list.length < 2) continue;
    const ids = list.map((r) => r.id).sort();
    const sig = ids.join(",");
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push({ reason: key.startsWith("p:") ? "phone" : "name",
      clients: list.map(({ ph, nm, kp, kn, digits, ...c }) => c) });
  }
  return { data: out.sort((a, b) => (a.reason === b.reason ? 0 : a.reason === "phone" ? -1 : 1)).slice(0, 200) };
}
