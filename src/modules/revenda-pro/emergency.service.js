import { QueryTypes } from "sequelize";
import { sequelize, AdminUser, Partner } from "../../db/models/index.js";
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { alertLater, day, months as nMonths } from "../notifications/alerts.service.js";
import { creditBalanceOf } from "../credits/credit-ledger.js";
import { canManageNetwork, isHouse, panelState } from "./panel.policy.js";

/**
 * Renovação emergencial: a revenda precisa renovar e quem está acima não consegue (sem crédito, em teste, vencida ou
 * bloqueada). Ela paga 1 mês direto à rede (admin ou DeltaTV) e continua onde está; a revenda acima é avisada de que isso não
 * pode virar rotina. Se virar (EMERGENCY_LIMIT meses seguidos), a renovação também a leva para o topo, com a rede que tem abaixo.
 * Tudo só com o pagamento confirmado.
 */
export const EMERGENCY_LIMIT = 3; // nesta renovação emergencial seguida a revenda sai da rede de quem está acima
const MONTH_MIN_DAYS = 20, MONTH_MAX_DAYS = 60; // duas emergenciais contam como meses seguidos se houver de 20 a 60 dias entre elas
export const EMERGENCY_TRIES = 3; // tentativas de renovar com quem está acima antes de a emergencial ser liberada
export const TRY_MINUTES = 5; // espera depois de cada tentativa: 3 tentativas = liberada 15 minutos depois da primeira
const DAY = 86_400_000;
const select = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });

const localDay = (at) => new Date(at).toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
/** Do dia do vencimento (horário de Brasília) em diante. Antes disso as tentativas não contam. */
export const isDueDay = (partner, now = new Date()) => localDay(partner.endsAt) <= localDay(now);

/** Por que quem está acima não consegue renovar agora, ou null se consegue. */
async function blockOf(seller) {
  if (!seller || seller.status !== "active") return "unavailable";
  if (seller.panelPlan === "trial") return "trial";
  if (!seller.panelPlan || panelState(seller) === "disabled") return "expired";
  if (!canManageNetwork(seller)) return "unavailable";
  return (await creditBalanceOf(seller.id)) < 1 ? "no_credit" : null;
}

// As tentativas valem por 24 h, para este vencimento e esta revenda acima: renovou ou mudou de lugar, começa do zero.
const DUE = "to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')";
const LAST = "CAST(renew_tries->>'at' AS timestamptz)";
const TRIES = `CASE WHEN renew_tries->>'from' = CAST(parent_partner_id AS text) AND renew_tries->>'due' = ${DUE} AND ${LAST} > now() - interval '24 hours' THEN CAST(renew_tries->>'n' AS int) ELSE 0 END`;
const WAIT = `CASE WHEN ${TRIES} > 0 THEN GREATEST(0, CEIL(EXTRACT(epoch FROM ${LAST} + interval '${TRY_MINUTES} minutes' - now())))::int ELSE 0 END`;
const dueOf = (partner) => new Date(partner.endsAt).toISOString();

/** Quantos meses seguidos de emergencial com esta revenda acima, contando a de agora. Uma renovação normal feita por ela zera a conta. */
async function streakOf(partnerId, from, transaction) {
  const rows = await select(`SELECT x.at FROM (
      SELECT paid_at AS at FROM revenda_pro_orders WHERE partner_id=:id AND status='paid' AND emergency->>'from'=:from
      UNION ALL SELECT paid_at FROM pix_charges WHERE partner_id=:id AND status='paid' AND emergency->>'from'=:from) x
    WHERE x.at > COALESCE((SELECT max(created_at) FROM reseller_panel_renewals WHERE child_partner_id=:id AND parent_partner_id=CAST(:from AS uuid)), '-infinity')
    ORDER BY x.at DESC LIMIT 50`, { id: partnerId, from }, transaction);
  let n = 1, last = Date.now();
  for (const { at } of rows) {
    const t = new Date(at).getTime(), days = (last - t) / DAY;
    if (days > MONTH_MAX_DAYS) break;
    if (days >= MONTH_MIN_DAYS) { n += 1; last = t; } // mais perto que isso é o mesmo mês
  }
  return n;
}

/** Esta conta usa a renovação emergencial? No topo, ou direto abaixo de uma conta própria, o pagamento já vai para a rede. */
export async function hasUpline(partner) {
  if (!partner.parentPartnerId || !partner.panelPlan || partner.status !== "active" || isHouse(partner)) return false;
  return !isHouse(await Partner.findByPk(partner.parentPartnerId, { attributes: ["id", "revendaHouse"] }));
}

/** null = quem está acima consegue renovar (ou a conta já paga direto à rede). */
export async function emergencyOf(partner) {
  if (!(await hasUpline(partner))) return null;
  const seller = await Partner.findByPk(partner.parentPartnerId);
  const reason = await blockOf(seller);
  if (!reason) return null;
  const [[{ paid }], [{ tv }], [{ tries, wait }], streak] = await Promise.all([
    select(`SELECT EXISTS (SELECT 1 FROM revenda_pro_orders WHERE partner_id=:id AND seller_partner_id=:seller AND status IN ('claimed','waiting')) AS paid`,
      { id: partner.id, seller: partner.parentPartnerId }),
    select(`WITH RECURSIVE up AS (SELECT id, parent_partner_id, app_renew_enabled, 0 AS depth FROM partners WHERE id=:id
        UNION ALL SELECT p.id, p.parent_partner_id, p.app_renew_enabled, up.depth+1 FROM partners p JOIN up ON p.id=up.parent_partner_id WHERE up.depth<50)
      SELECT COALESCE(bool_or(app_renew_enabled) FILTER (WHERE parent_partner_id IS NULL), false) AS tv FROM up`, { id: partner.id }),
    select(`SELECT ${TRIES} AS tries, ${WAIT} AS wait FROM partners WHERE id=:id`, { id: partner.id }),
    streakOf(partner.id, partner.parentPartnerId),
  ]);
  return { reason, sellerId: partner.parentPartnerId, sellerName: seller?.name ?? "sua revenda acima", tries, needed: EMERGENCY_TRIES, waitSeconds: wait, dueDay: isDueDay(partner), available: isDueDay(partner) && tries >= EMERGENCY_TRIES && wait === 0,
    leaves: streak >= EMERGENCY_LIMIT, alreadyPaid: paid, losesTvRenewal: tv && !partner.appRenewEnabled };
}

/**
 * A revenda tentou pagar o painel do jeito normal. Se quem está acima não consegue renovar agora, conta a tentativa, avisa quem
 * está acima (uma vez por vencimento) e recusa. Se consegue, não faz nada e o pagamento segue.
 */
export async function tryUpline(partner) {
  const e = await emergencyOf(partner);
  if (!e) return;
  // Uma tentativa só conta 5 minutos depois da outra (conferido no banco: dois cliques juntos contam um).
  const [counted] = !e.dueDay ? [] : await select(`UPDATE partners SET renew_tries = jsonb_build_object('from', parent_partner_id, 'due', ${DUE}, 'n', ${TRIES} + 1, 'at', now())
    WHERE id=:id AND ${TRIES} < ${EMERGENCY_TRIES} AND ${WAIT} = 0 RETURNING CAST(renew_tries->>'n' AS int) AS n`, { id: partner.id });
  alertLater(e.sellerId, { kind: "network", severity: "warning", link: "#/creditos", key: `renew-try:${partner.id}:${new Date(partner.endsAt).toISOString()}`,
    title: `${partner.name} tentou renovar e você não pôde atender`,
    message: `${e.reason === "no_credit" ? "Você está sem crédito. Compre créditos" : "O seu painel não está ativo. Regularize o seu painel"} para renovar esta revenda. Se ela não conseguir renovar com você, poderá fazer uma renovação emergencial direto com a rede, e se isso virar rotina ela sai da sua rede.` });
  const n = counted?.n ?? e.tries, wait = counted ? TRY_MINUTES : Math.ceil(e.waitSeconds / 60);
  const next = !e.dueDay ? "Fale com ele e tente de novo." : n < EMERGENCY_TRIES ? `Fale com ele e tente de novo. Tentativa ${n} de ${EMERGENCY_TRIES} para a renovação emergencial${wait ? `; a próxima conta em ${wait} min` : ""}.`
    : wait ? `Fale com ele. Tentativa ${n} de ${EMERGENCY_TRIES}: a renovação emergencial é liberada em ${wait} min.` : "Se for urgente, use a renovação emergencial.";
  throw new AppError(409, "UPLINE_CANT_RENEW", `Seu master não pode te renovar agora. ${next}`);
}

/** Confere no servidor, na hora de cobrar. Devolve o que fica gravado no pedido. */
export async function requireEmergency(partner, months) {
  const e = await emergencyOf(partner);
  if (!e) throw new AppError(409, "EMERGENCY_NOT_NEEDED", "A renovação emergencial não é necessária: quem está acima de você já pode te renovar. Atualize a página.");
  if (!e.dueDay) throw new AppError(409, "EMERGENCY_TOO_EARLY", `A renovação emergencial só pode ser liberada no dia do vencimento (${day(partner.endsAt)}).`);
  if (!e.available) throw new AppError(409, "EMERGENCY_TRY_UPLINE", `Tente primeiro renovar com ${e.sellerName}.`);
  if (!e.leaves && months !== 1) throw new AppError(422, "EMERGENCY_ONE_MONTH", "A renovação emergencial é de 1 mês por vez.");
  return { from: e.sellerId, name: e.sellerName, reason: e.reason, leaves: e.leaves, due: dueOf(partner) };
}

/** A árvore muda sob esta trava. Pegar ANTES de travar o pedido e as contas (mesma ordem de moveAccount). */
export const lockTree = (transaction) => select(`SELECT pg_advisory_xact_lock(hashtext('revenda-pro:tree'))`, {}, transaction);

/**
 * Pagamento confirmado, com a conta travada e ANTES de somar os meses. Nas primeiras vezes só conta; quando virou rotina, tira a
 * conta de baixo da revenda. null = já mudou de lugar ou quem está acima a renovou antes de o pagamento cair: só soma os meses.
 */
export async function applyEmergency(transaction, partner, emergency, actor) {
  if (!emergency?.from || partner.parentPartnerId !== emergency.from || dueOf(partner) !== emergency.due) return null;
  const count = await streakOf(partner.id, emergency.from, transaction);
  // `leaves` foi mostrado a quem pagou: ninguém sai da rede sem ter sido avisado na tela.
  const left = Boolean(emergency.leaves) && count >= EMERGENCY_LIMIT;
  let children = 0;
  if (left) {
    await partner.update({ parentPartnerId: null }, { transaction }); // quem está abaixo continua apontando para ela: a rede vai junto
    // Pix ainda não pago à revenda antiga perde o sentido; o que já foi pago ou avisado continua para ela resolver.
    await sequelize.query(`UPDATE revenda_pro_orders SET status='cancelled' WHERE partner_id=:id AND seller_partner_id=:from AND status='pending'`,
      { replacements: { id: partner.id, from: emergency.from }, transaction });
    [{ n: children }] = await select(`SELECT count(*)::int AS n FROM partners WHERE parent_partner_id=:id AND status<>'deleted'`, { id: partner.id }, transaction);
  }
  await audit({ actor, action: left ? "revenda.account.emergency_leave" : "revenda.account.emergency_renew", entityType: "partner", entityId: partner.id,
    metadata: { from: emergency.from, reason: emergency.reason, count, children }, transaction });
  return { ...emergency, left, count, children };
}

const WHY = {
  no_credit: "Você não tinha crédito para renovar",
  trial: "O seu painel ainda estava em teste e não podia renovar",
  expired: "O seu painel estava vencido e não podia renovar",
  unavailable: "A sua conta não estava ativa e não podia renovar",
};
const TIP = "Não perca clientes: mantenha o seu painel em dia e sempre um saldo de crédito para renovar as revendas abaixo de você.";
/** Depois do commit. `ref` = pedido, para nunca avisar duas vezes. */
export async function tellEmergency(partnerId, done, { ref, months }) {
  const partner = await Partner.findByPk(partnerId, { attributes: ["id", "name", "endsAt", "ownerAdminId"] });
  const owner = partner.ownerAdminId ? await AdminUser.findByPk(partner.ownerAdminId, { attributes: ["name"] }) : null;
  const network = owner?.name ?? "DeltaTV", why = `${WHY[done.reason] ?? WHY.unavailable} ${partner.name}, que está abaixo de você.`;
  const renewed = `O seu painel foi renovado por ${nMonths(months)}, até ${day(partner.endsAt)}.`;
  if (!done.left) {
    const last = done.count + 1 >= EMERGENCY_LIMIT;
    alertLater(done.from, { kind: "network", severity: "warning", link: "#/creditos", key: `emergency-kept:${ref}`,
      title: `${last ? "Último aviso: " : ""}${partner.name} precisou de renovação emergencial`,
      message: `${why} Por isso ela pagou direto a ${network}. Desta vez ela continua na sua rede, mas isso não deve se repetir nem virar rotina: foi a ${done.count}ª renovação emergencial seguida. ${last ? "Se acontecer de novo no próximo mês, ela" : `Na ${EMERGENCY_LIMIT}ª, ela`} sai da sua rede. ${TIP}` });
    alertLater(partner.id, { kind: "network", severity: "success", link: "#/creditos", key: `emergency-done:${ref}`,
      title: "Renovação emergencial feita",
      message: `${renewed} Você continua na rede de ${done.name}, que já foi avisado. Este recurso é só para emergências e não deve virar rotina: combine a próxima renovação com ele.` });
    return;
  }
  alertLater(done.from, { kind: "network", severity: "warning", link: "#/revendas", key: `emergency-lost:${ref}`,
    title: `${partner.name} saiu da sua rede`,
    message: `${why} Foi a ${done.count}ª renovação emergencial seguida, e por esse motivo tivemos que removê-la da sua rede.${done.children ? " A rede abaixo dela foi junto." : ""} ${TIP}` });
  alertLater(partner.id, { kind: "network", severity: "success", link: "#/creditos", key: `emergency-left:${ref}`,
    title: "Renovação feita: você agora está no topo da rede",
    message: `${renewed} Você foi desvinculado da rede de ${done.name} e agora está no topo, vinculado apenas a ${network}. As próximas mensalidades e os créditos você paga direto a ${network}.${done.children ? " A sua rede continua com você e agora começa a partir da sua conta." : ""}` });
}
