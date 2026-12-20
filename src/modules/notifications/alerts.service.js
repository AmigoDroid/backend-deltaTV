/**
 * Avisos automáticos do painel da revenda (o sino): pagamento confirmado, pagamento recebido, créditos repassados,
 * painel renovado, chamado respondido, nova revenda pelo convite e vencimento do painel.
 *
 * - Sempre DEPOIS do commit da operação: um aviso que falha nunca desfaz um pagamento ou uma renovação.
 * - Nunca leva dado sensível (chave Pix, token, telefone): só nome da revenda, valores e datas.
 * - `key` (opcional) evita aviso repetido: o mesmo par revenda+key só entra uma vez.
 */
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";

const SEVERITIES = new Set(["info", "success", "important", "warning"]);
const cut = (s, n) => String(s ?? "").trim().slice(0, n);

/** Grava um aviso para a revenda. Não lança erro: só registra no log. */
export async function alertPartner(partnerId, { kind, title, message, severity = "info", link = null, key = null }) {
  if (!partnerId || !title || !message) return false;
  try {
    const rows = await sequelize.query(
      `INSERT INTO panel_alerts (partner_id, kind, title, message, severity, link, dedupe_key)
       VALUES (:partnerId, :kind, :title, :message, :severity, :link, :key)
       ON CONFLICT (partner_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING RETURNING id`,
      {
        type: QueryTypes.SELECT,
        replacements: {
          partnerId, kind: cut(kind || "info", 32), title: cut(title, 140), message: cut(message, 2000),
          severity: SEVERITIES.has(severity) ? severity : "info", link: link ? cut(link, 200) : null, key: key ? cut(key, 160) : null,
        },
      },
    );
    return rows.length > 0;
  } catch (error) {
    console.error("[avisos] não foi possível gravar o aviso:", error?.message || error);
    return false;
  }
}

/** Dispara sem esperar (para não atrasar a resposta da operação principal). */
export const alertLater = (partnerId, alert) => { alertPartner(partnerId, alert).catch(() => {}); };

export const money = (cents) => (Number(cents || 0) / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
export const day = (d) => (d ? new Date(d).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" }) : "");
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
export const credits = (n) => plural(Number(n), "crédito", "créditos");
export const months = (n) => plural(Number(n), "mês", "meses");

/* ---------- leitura (sino) ---------- */

const ALERT_COLUMNS = `id, kind, title, message, severity, link, read_at AS "readAt", created_at AS "createdAt"`;

export async function listAlerts(partnerId, limit) {
  const [rows, [{ unread }]] = await Promise.all([
    sequelize.query(`SELECT ${ALERT_COLUMNS} FROM panel_alerts WHERE partner_id=:partnerId ORDER BY created_at DESC LIMIT :limit`,
      { type: QueryTypes.SELECT, replacements: { partnerId, limit } }),
    sequelize.query(`SELECT count(*)::int AS unread FROM panel_alerts WHERE partner_id=:partnerId AND read_at IS NULL`,
      { type: QueryTypes.SELECT, replacements: { partnerId } }),
  ]);
  return { rows, unread };
}

export async function readAlert(partnerId, id) {
  const rows = await sequelize.query(`UPDATE panel_alerts SET read_at=COALESCE(read_at, now()), updated_at=now()
    WHERE id=:id AND partner_id=:partnerId RETURNING id`, { type: QueryTypes.SELECT, replacements: { id, partnerId } });
  return rows.length > 0;
}

export async function readAllAlerts(partnerId) {
  const rows = await sequelize.query(`UPDATE panel_alerts SET read_at=now(), updated_at=now()
    WHERE partner_id=:partnerId AND read_at IS NULL RETURNING id`, { type: QueryTypes.SELECT, replacements: { partnerId } });
  return rows.length;
}

/* ---------- vencimento do painel (gerado na hora em que o sino é aberto, sem agendador) ---------- */

const DAY = 86_400_000;

/**
 * Painel vencendo em até 3 dias, no último dia ou vencido (carência). Cada vencimento gera no máximo
 * um aviso por faixa: renovar muda a data e zera os avisos.
 */
export async function ensureExpiryAlerts(partner, now = new Date()) {
  if (!partner?.panelPlan || partner.revendaHouse || !partner.endsAt || partner.status !== "active") return;
  const ends = new Date(partner.endsAt);
  const left = Math.ceil((ends.getTime() - now.getTime()) / DAY);
  const stamp = ends.toISOString().slice(0, 16);
  const trial = partner.panelPlan === "trial";
  const what = trial ? "O seu teste" : "O seu painel";
  const renew = partner.parentPartnerId
    ? "Renove em Créditos > Pagar meu painel para os seus clientes não perderem o acesso."
    : "Pague a mensalidade em Créditos para os seus clientes não perderem o acesso.";
  if (left <= 0) {
    const grace = trial ? 0 : Number(partner.panelGraceDays || 0);
    const until = new Date(ends.getTime() + grace * DAY);
    if (until <= now) return; // painel já desativado: a tela de painel desativado explica
    await alertPartner(partner.id, {
      kind: "plan", severity: "warning", link: "#/creditos", key: `plan-expired:${stamp}`,
      title: `${what} venceu`,
      message: `${what} venceu em ${day(ends)}. O painel e os clientes funcionam só até ${day(until)}. ${renew}`,
    });
  } else if (left <= 1) {
    await alertPartner(partner.id, {
      kind: "plan", severity: "warning", link: "#/creditos", key: `plan-due1:${stamp}`,
      title: `${what} vence amanhã`, message: `${what} vence em ${day(ends)}. ${renew}`,
    });
  } else if (left <= 3) {
    await alertPartner(partner.id, {
      kind: "plan", severity: "important", link: "#/creditos", key: `plan-due3:${stamp}`,
      title: `${what} vence em ${left} dias`, message: `${what} vence em ${day(ends)}. ${renew}`,
    });
  }
}

/** Testes grátis que acabaram: um aviso por teste ("chame para fechar"). Chamado quando o sino consulta. */
export async function ensureTrialAlerts(partnerId) {
  if (!partnerId) return 0;
  const rows = await sequelize.query(
    `UPDATE reseller_clients SET trial_notified_at = now()
      WHERE partner_id = :partnerId AND is_trial AND trial_notified_at IS NULL
        AND trial_ends_at <= now() AND trial_ends_at > now() - interval '3 days'
      RETURNING id, name, mac, trial_ends_at AS "endsAt"`,
    { replacements: { partnerId }, type: QueryTypes.SELECT });
  for (const r of rows) {
    await alertPartner(partnerId, {
      kind: "trial", severity: "important", title: "Teste grátis acabou",
      message: `O teste de ${r.name || String(r.mac).trim()} acabou. Chame no WhatsApp para fechar a venda.`,
      link: "#/clientes/teste-acabou", key: `trial-ended:${r.id}:${new Date(r.endsAt).getTime()}`,
    });
  }
  return rows.length;
}
