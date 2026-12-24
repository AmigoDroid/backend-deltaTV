import { macHex } from "../../shared/mac.js";
import { cleanText, DUE_SOON_DAYS, FILTERS } from "./client.rules.js";

/**
 * SQL da lista unificada de clientes (função pura: devolve texto + parâmetros nomeados, sem tocar no banco).
 * Valores NUNCA são concatenados no texto: tudo que vem do usuário vai em `replacements`.
 */
export const TODAY = `(now() AT TIME ZONE 'America/Sao_Paulo')::date`;

// Clientes em teste grátis ficam fora de "vencidos"/"vencem em breve" (não são cobrança) e têm filtros próprios.
const PAYING = "NOT COALESCE(c.is_trial, false)";
const FILTER_SQL = {
  all: "TRUE",
  overdue: `c.due_date < ${TODAY} AND ${PAYING}`,
  due_soon: `c.due_date >= ${TODAY} AND c.due_date <= ${TODAY} + ${DUE_SOON_DAYS} AND ${PAYING}`,
  no_due: `c.id IS NOT NULL AND c.due_date IS NULL AND ${PAYING}`,
  unregistered: "c.id IS NULL",
  trial: "c.is_trial AND (c.trial_ends_at IS NULL OR c.trial_ends_at > now())",
  trial_ended: "c.is_trial AND c.trial_ends_at <= now()",
};

/**
 * TVs do revendedor: ativadas pela parceria/código dele OU com licença que ele é dono (ativação direta pelo estoque,
 * em que activations.partner_id fica nulo). Usa o parâmetro nomeado :p.
 */
export const ownActivations = (removed = false) => `
      SELECT a.id, a.mac, a.device_id, a.status, a.activated_at, COALESCE(a.granted_license_id, a.license_id) AS license_ref
        FROM activations a
        LEFT JOIN licenses ol ON ol.id = COALESCE(a.granted_license_id, a.license_id)
       WHERE ${removed ? "TRUE" : "a.status <> 'revoked'"} AND a.mac IS NOT NULL
         AND (a.partner_id = :p OR ol.owner_partner_id = :p)`;
export const OWN_ACTIVATIONS = ownActivations(false);

const escLike = (s) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

export function buildListSql({ partnerId, q, filter = "all", limit, offset, online, removed = false, windowSeconds = 90 }) {
  if (!FILTERS.includes(filter)) throw new Error("filtro inválido");
  const text = cleanText(q) ?? null;
  const hex = macHex(text);
  const digits = String(text ?? "").replace(/\D/g, "");
  // Só trata a busca como MAC quando ela PARECE um MAC (senão "Ana" casaria com todo MAC que tenha A).
  const macLike = !!text && /^[0-9a-f:.\-\s]+$/i.test(text) && hex.length >= 4;
  const phoneLike = digits.length >= 4;

  const conds = [];
  if (text) {
    conds.push("c.name ILIKE :like", "c.address ILIKE :like", "c.phone ILIKE :like");
    if (phoneLike) conds.push("regexp_replace(c.phone, '[^0-9]', '', 'g') LIKE :digits");
    if (macLike) conds.push("replace(k.mac, ':', '') LIKE :hex",
      // cliente com vários aparelhos: o MAC de qualquer aparelho dele encontra o cartão do cliente
      "(c.group_id IS NOT NULL AND EXISTS (SELECT 1 FROM reseller_clients gm WHERE gm.partner_id = :p AND gm.group_id = c.group_id AND replace(gm.mac, ':', '') LIKE :hex))");
  }
  const search = text ? `AND (${conds.join(" OR ")})` : "";

  // Presença: aparelho da lista OU, no cadastro sem lista (apagada/ainda não enviada), o aparelho com o mesmo MAC
  // (ex.: MSX ligado na tela do QR) — devices.last_seen_at dentro da janela.
  // Cliente com vários aparelhos: online quando QUALQUER aparelho dele está ligado.
  const seen = `(EXISTS (SELECT 1 FROM devices pd WHERE (pd.id = act.device_id OR (act.device_id IS NULL AND pd.mac = upper(trim(k.mac))))
    AND pd.last_seen_at >= now() - (:win * interval '1 second'))
    OR (c.group_id IS NOT NULL AND EXISTS (SELECT 1 FROM reseller_clients gm JOIN devices gd ON gd.mac = upper(trim(gm.mac))
      WHERE gm.partner_id = :p AND gm.group_id = c.group_id AND gd.last_seen_at >= now() - (:win * interval '1 second'))))`;
  const presence = online === "true" ? `AND ${seen}` : online === "false" ? `AND NOT ${seen}` : "";
  const from = `
    FROM keys k
    LEFT JOIN reseller_clients c ON c.partner_id = :p AND c.mac = k.mac
    LEFT JOIN act ON act.mac = k.mac
    LEFT JOIN licenses l ON l.id = act.license_ref
    WHERE ${FILTER_SQL[filter]} ${search} ${presence}
      AND (c.group_id IS NULL OR c.group_id = c.id)`; // aparelhos extras aparecem dentro do cartão do cliente principal
  const cte = `
    WITH mine AS (${ownActivations(removed)}), keys AS (
      SELECT mac FROM reseller_clients WHERE partner_id = :p
      UNION
      SELECT mac FROM mine
    ), act AS (
      SELECT DISTINCT ON (mac) id, mac, device_id, status, activated_at, license_ref
        FROM mine
       ORDER BY mac, (status = 'revoked'), activated_at DESC
    )`;
  return {
    countSql: `${cte} SELECT count(*)::int AS total ${from}`,
    rowsSql: `${cte}
      SELECT k.mac, c.id AS client_id, c.group_id, c.device_id AS linked_device_id, act.device_id AS activation_device_id, c.name, c.phone, c.address, c.price_cents, c.notes,
             to_char(c.due_date, 'YYYY-MM-DD') AS due_date, (c.due_date - ${TODAY}) AS days_left,
             COALESCE(c.is_trial, false) AS is_trial, c.trial_ends_at, c.trial_converted_at, c.created_at AS client_since,
             act.id AS activation_id, act.status AS activation_status, act.activated_at,
             l.status AS license_status, l.expires_at AS license_expires_at
      ${from}
      ORDER BY (c.due_date IS NULL), c.due_date ASC, c.name ASC NULLS LAST, k.mac ASC
      LIMIT :limit OFFSET :offset`,
    replacements: {
      p: partnerId, limit, offset, ...(presence ? { win: Math.trunc(windowSeconds) } : {}),
      ...(text ? { like: `%${escLike(text)}%` } : {}), ...(phoneLike ? { digits: `%${digits}%` } : {}), ...(macLike ? { hex: `%${hex}%` } : {}),
    },
  };
}

/** Todos os aparelhos (linhas) dos clientes com vários aparelhos da página: mesmo formato das linhas da lista. */
export function membersSql() {
  return `WITH mine AS (${ownActivations(false)}), act AS (
      SELECT DISTINCT ON (mac) id, mac, device_id, status, activated_at, license_ref
        FROM mine ORDER BY mac, (status = 'revoked'), activated_at DESC)
    SELECT c.mac, c.id AS client_id, c.group_id, c.device_id AS linked_device_id, act.device_id AS activation_device_id, c.name, c.phone, c.address,
           c.price_cents, c.notes, to_char(c.due_date, 'YYYY-MM-DD') AS due_date, (c.due_date - ${TODAY}) AS days_left,
           COALESCE(c.is_trial, false) AS is_trial, c.trial_ends_at, c.trial_converted_at, c.created_at AS client_since,
           act.id AS activation_id, act.status AS activation_status, act.activated_at, l.status AS license_status, l.expires_at AS license_expires_at
      FROM reseller_clients c
      LEFT JOIN act ON act.mac = c.mac
      LEFT JOIN licenses l ON l.id = act.license_ref
     WHERE c.partner_id = :p AND c.group_id IN (:groups)
     ORDER BY c.group_id, (c.id = c.group_id) DESC, c.created_at ASC`;
}

/** Linhas de MACs escolhidos: a TV com a ficha dela, ou só um dos dois. Mesmo formato das linhas da lista. */
export function byMacSql() {
  return `WITH mine AS (${ownActivations(false)}), act AS (
      SELECT DISTINCT ON (mac) id, mac, device_id, status, activated_at, license_ref
        FROM mine WHERE mac IN (:macs) ORDER BY mac, (status = 'revoked'), activated_at DESC), k AS (
      SELECT mac FROM act UNION SELECT mac FROM reseller_clients WHERE partner_id = :p AND mac IN (:macs))
    SELECT k.mac, c.id AS client_id, c.group_id, c.device_id AS linked_device_id, act.device_id AS activation_device_id, c.name, c.phone, c.address,
           c.price_cents, c.notes, to_char(c.due_date, 'YYYY-MM-DD') AS due_date, (c.due_date - ${TODAY}) AS days_left,
           COALESCE(c.is_trial, false) AS is_trial, c.trial_ends_at, c.trial_converted_at, c.created_at AS client_since,
           act.id AS activation_id, act.status AS activation_status, act.activated_at, l.status AS license_status, l.expires_at AS license_expires_at
      FROM k
      LEFT JOIN reseller_clients c ON c.partner_id = :p AND c.mac = k.mac
      LEFT JOIN act ON act.mac = k.mac
      LEFT JOIN licenses l ON l.id = act.license_ref
     ORDER BY c.created_at ASC NULLS LAST, k.mac`;
}
