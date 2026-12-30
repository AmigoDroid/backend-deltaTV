/**
 * E-mail de DNS fora do ar. Regras para avisar só do que importa:
 *  - todos os DNS do código sem NENHUMA resposta há 5 minutos ou mais (uma piscada não avisa);
 *  - um e-mail por endereço, juntando contas e DNS; no máximo 1 por hora;
 *  - o mesmo código só volta a avisar depois de recuperar e de 6 h do último aviso;
 *  - se metade ou mais dos DNS que estavam bons cair junto, a suspeita é a internet da própria VPS: não avisa e registra no log.
 * Marca o aviso em code_failovers.outage_notified_at. Quem pode receber: recurso "alertas por e-mail" do plano da conta.
 */
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { env } from "../../config/env.js";
import { renderMail } from "../mail/mail.render.js";
import { sendMail } from "../mail/mail.transport.js";
import { getServicePlan } from "../service-plans/plan.service.js";
import { probeTargetKey } from "./probe-dedup.js";

const MIN = 60_000;
export const OUTAGE_MINUTES = 5;
const EMAIL_GAP = 60 * MIN, MAX_EMAILS = 20;
const q = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const lastSent = new Map(); // e-mail -> hora do último envio
export const _reset = () => lastSent.clear();

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const joinPt = (l) => (l.length < 2 ? l.join("") : `${l.slice(0, -1).join(", ")} e ${l.at(-1)}`);
const clock = (ms, now) => new Date(ms).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", ...(now - ms > 12 * 60 * MIN && { day: "2-digit", month: "2-digit" }) }).replace(", ", " às ");
export function lasting(ms) {
  const m = Math.floor(ms / MIN);
  if (m < 60) return plural(m, "minuto", "minutos");
  if (m < 48 * 60) return `${Math.floor(m / 60)} h${m % 60 ? ` e ${m % 60} min` : ""}`;
  return plural(Math.floor(m / 1440), "dia", "dias");
}
/** O motivo técnico em palavras de quem vende, não de quem programa. */
export function reasonText(error) {
  const e = String(error || "");
  if (/HTTP 429/.test(e)) return "ele respondeu que está recebendo acessos demais";
  if (/HTTP 5\d\d/.test(e)) return `ele respondeu com erro interno (${e.match(/HTTP 5\d\d/)[0]})`;
  if (/ENOTFOUND|ENODATA/.test(e)) return "o endereço dele não existe mais na internet (domínio vencido ou apagado)";
  if (/EAI_AGAIN/.test(e)) return "o endereço dele não foi encontrado na internet";
  if (/ECONNREFUSED/.test(e)) return "a máquina dele está ligada, mas recusou a conexão";
  if (/certificate|SSL|TLS|CERT/i.test(e)) return "o certificado de segurança (https) dele está com problema";
  return "ele não respondeu";
}

/** Monta o e-mail. items: [{ account, names: [..], codes: [..], since, tvs, error }] */
export function outageMail(items, { now, accounts, link }) {
  const one = items.length === 1 ? items[0] : null;
  const subject = one ? `DNS fora do ar${one.since ? ` há ${lasting(now - one.since)}` : ""}: ${joinPt(one.names)}` : `${items.length} DNS fora do ar`;
  const block = (i) => [
    i.names.length > 1 ? `${joinPt(i.names)} (todos os DNS do código)` : i.names[0],
    ...(accounts > 1 ? [`Conta: ${i.account}`] : []),
    i.since ? `Sem resposta desde ${clock(i.since, now)} (há ${lasting(now - i.since)})` : "Nunca respondeu desde que foi cadastrado",
    `${i.codes.length === 1 ? "Código" : "Códigos"}: ${joinPt(i.codes)}`,
    `TVs usando: ${i.tvs}`,
    `O que aconteceu: ${reasonText(i.error)}.`,
  ].join("\n");
  const body = `${one ? "Este DNS parou de responder" : "Estes DNS pararam de responder"} e as TVs que dependem dele${one ? "" : "s"} podem ficar sem canais.\n\n${items.map(block).join("\n\n")}\n\n`
    + `O que fazer: fale com o fornecedor do servidor. Se ele não voltar, você pode migrar os clientes para outro DNS no painel:\n${link}\n\n`
    + `Só avisamos quando o DNS fica ${OUTAGE_MINUTES} minutos sem nenhuma resposta. Quedas rápidas aparecem apenas no painel, em Saúde da DNS.`;
  return { subject, body };
}

/** Metade ou mais dos endereços que respondiam há pouco caiu junto? Então o problema deve ser daqui. */
export function looksLocal(servers, now) {
  const byUrl = new Map();
  for (const s of servers) byUrl.set(probeTargetKey(s.baseUrl), s);
  const recent = [...byUrl.values()].filter((s) => s.lastGoodAt && now - new Date(s.lastGoodAt) < 45 * MIN);
  const down = recent.filter((s) => s.state === "down");
  return down.length >= 3 && down.length * 2 >= recent.length ? { down: down.length, total: recent.length } : null;
}

const SERVERS = `srv AS (SELECT c.id AS code_id, c.code, c.partner_id, pp.id AS provider_id, pp.name, h.state, h.last_checked_at, h.last_good_at, h.last_error
  FROM partner_codes c
  JOIN LATERAL (SELECT sp.provider_id FROM code_server_pools sp WHERE sp.code_id = c.id
    UNION SELECT c.provider_id WHERE c.provider_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM code_server_pools x WHERE x.code_id = c.id)) l ON true
  JOIN partner_providers pp ON pp.id = l.provider_id AND pp.status = 'active' AND pp.deleted_at IS NULL
  LEFT JOIN provider_health h ON h.provider_id = pp.id
  WHERE c.status = 'active' AND c.deleted_at IS NULL)`;

/** Uma rodada (o monitor chama a cada 3 ciclos). `freshMs`: medição mais velha que isso não vale. Devolve quantos e-mails saíram. */
export async function alertOutages({ freshMs = 180_000, now = Date.now(), send = sendMail } = {}) {
  // Recuperou e já passaram 6 h do aviso: libera para um próximo problema.
  await sequelize.query(`WITH ${SERVERS} UPDATE code_failovers f SET outage_notified_at = NULL, updated_at = now()
    WHERE f.outage_notified_at < now() - interval '6 hours' AND EXISTS (SELECT 1 FROM srv WHERE srv.code_id = f.code_id AND srv.state IN ('healthy', 'slow'))`);
  if (!env.mail.configured) return 0;
  const rows = await q(`WITH ${SERVERS} SELECT s.code_id AS "codeId", s.code, s.partner_id AS "partnerId", p.name AS account, p.kind, lower(trim(p.contact_email)) AS email, (array_agg(s.provider_id ORDER BY s.provider_id)) AS "providerIds",
      array_agg(DISTINCT s.name) AS names, max(s.last_good_at) AS since, bool_and(s.last_good_at IS NULL) AS never, (array_agg(s.last_error ORDER BY s.last_checked_at DESC))[1] AS error,
      (SELECT count(*)::int FROM activations a WHERE a.partner_code_id = s.code_id AND a.status = 'active') AS tvs
    FROM srv s JOIN partners p ON p.id = s.partner_id AND p.status = 'active' AND p.contact_email IS NOT NULL
    LEFT JOIN code_failovers f ON f.code_id = s.code_id
    WHERE f.outage_notified_at IS NULL
    GROUP BY s.code_id, s.code, s.partner_id, p.name, p.kind, p.contact_email
    HAVING bool_and(COALESCE(s.state = 'down' AND s.last_checked_at > CAST(:fresh AS timestamptz) AND (s.last_good_at IS NULL OR s.last_good_at <= CAST(:cutoff AS timestamptz)), false))
    ORDER BY s.code`, { fresh: new Date(now - freshMs).toISOString(), cutoff: new Date(now - OUTAGE_MINUTES * MIN).toISOString() });
  if (!rows.length) return 0;

  const servers = await q(`SELECT pp.base_url AS "baseUrl", h.state, h.last_good_at AS "lastGoodAt" FROM partner_providers pp JOIN provider_health h ON h.provider_id = pp.id WHERE pp.status = 'active' AND pp.deleted_at IS NULL`, {});
  const local = looksLocal(servers, now);
  if (local) { console.warn(`[provider-monitor] ${local.down} de ${local.total} DNS caíram juntos: parece a internet da VPS. E-mails segurados.`); return 0; }

  const byEmail = new Map(), allowed = new Map();
  for (const r of rows) {
    if (!allowed.has(r.partnerId)) allowed.set(r.partnerId, Boolean((await getServicePlan(r.partnerId)).features.emailAlerts));
    if (!allowed.get(r.partnerId)) continue;
    if (!byEmail.has(r.email)) byEmail.set(r.email, []);
    byEmail.get(r.email).push(r);
  }
  let sent = 0;
  for (const [email, list] of byEmail) {
    if (now - (lastSent.get(email) || 0) < EMAIL_GAP) continue; // entra no próximo, se ainda estiver fora do ar
    if (sent >= MAX_EMAILS) { console.warn("[provider-monitor] limite de e-mails por rodada; o resto vai na próxima"); break; }
    // Códigos do mesmo DNS na mesma conta viram um item só.
    const items = new Map();
    for (const r of list) {
      const key = `${r.partnerId}|${r.providerIds.join()}`;
      const i = items.get(key) || items.set(key, { account: r.account, names: r.names, codes: [], since: r.never ? null : new Date(r.since).getTime(), tvs: 0, error: r.error }).get(key);
      i.codes.push(r.code); i.tvs += r.tvs;
    }
    const link = list.some((r) => r.kind === "reseller") ? `${env.revendaProUrl}/#/codigos/saude` : env.partnerPortalUrl;
    const mail = outageMail([...items.values()], { now, accounts: new Set(list.map((r) => r.partnerId)).size, link });
    try {
      await send({ to: email, ...renderMail(mail, { footer: env.mail.footer }) });
      lastSent.set(email, now); sent += 1;
      await sequelize.query(`INSERT INTO code_failovers (code_id, original_provider_id, current_provider_id, outage_notified_at)
        SELECT id, provider_id, provider_id, now() FROM partner_codes WHERE id IN (:ids) ON CONFLICT (code_id) DO UPDATE SET outage_notified_at = now(), updated_at = now()`, { replacements: { ids: list.map((r) => r.codeId) } });
    } catch (e) { console.error("[provider-monitor] alerta por e-mail:", e.message); }
  }
  for (const [email, at] of lastSent) if (now - at > EMAIL_GAP) lastSent.delete(email);
  return sent;
}
