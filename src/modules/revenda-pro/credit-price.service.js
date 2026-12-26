import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/models/index.js";
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { money } from "../notifications/alerts.service.js";
import { getPanelSettings } from "./settings.service.js";
import { PRICE_CEILING, addMarkup, canBuyCredits, canSetPrice, cascade, unitPriceOf, isHouse, isTopAccount, priceRuleFor } from "./panel.policy.js";

/** Preço do crédito em cada degrau da rede. As contas ficam em panel.policy.js (cascade); aqui, o banco e as permissões. */

/** Do topo até a conta. Uma conta própria da DeltaTV não vende: quem está logo abaixo dela é o topo. */
async function chainOf(partner, transaction) {
  const rows = await sequelize.query(`WITH RECURSIVE up AS (
      SELECT p.*, 0 AS depth FROM partners p WHERE p.id=:id
      UNION ALL SELECT p.*, up.depth + 1 FROM partners p JOIN up ON p.id = up.parent_partner_id WHERE up.depth < 200)
    SELECT id, panel_price_cents AS "panelPriceCents", panel_price_tiers AS "panelPriceTiers", panel_markup AS "panelMarkup",
      panel_can_price AS "panelCanPrice", panel_price_rule AS "panelPriceRule", revenda_house AS "revendaHouse" FROM up ORDER BY depth`,
  { replacements: { id: partner.id }, type: QueryTypes.SELECT, transaction });
  const cut = rows.findIndex((r, i) => i > 0 && isHouse(r));
  return { house: cut > 0 ? rows[cut] : null, chain: (cut > 0 ? rows.slice(0, cut) : rows).reverse() };
}

/** Tabela de crédito que esta conta paga: { base, tiers, rule, capCents }. */
export async function creditTable(partner, settings, transaction) {
  const { chain, house } = await chainOf(partner, transaction);
  return cascade(chain, settings, house);
}

/** O que a conta paga e por quanto o crédito sai para as revendas logo abaixo dela. */
export async function creditPrices(partner, settings, transaction) {
  const { chain, house } = await chainOf(partner, transaction);
  const buy = cascade(chain, settings, house);
  if (!canBuyCredits(partner) || isHouse(partner)) return { buy, selling: null };
  const sell = cascade([...chain, {}], settings, house);
  const own = canSetPrice(partner, settings) ? partner.panelMarkup ?? null : null;
  return { buy, selling: {
    canEdit: canSetPrice(partner, settings), markup: own?.mode ? { mode: own.mode, value: own.value } : null, ownTiers: own?.tiers ?? [], rule: { mode: buy.rule.mode, value: buy.rule.value ?? 0 }, capCents: buy.capCents,
    costCents: buy.base, sellCents: sell.base, tiers: sell.tiers.map((t) => ({ min: t.min, costCents: unitPriceOf(buy, t.min), sellCents: t.priceCents })),
  } };
}

/** Faixas da própria revenda: entre o que ela paga e o preço máximo, sem ficar mais cara quem compra mais. */
function assertOwnTiers(own, buy, sell, cap) {
  let last = sell.base;
  for (const { min, priceCents } of own) {
    const cost = unitPriceOf(buy, min), where = `Faixa de ${min} créditos:`;
    if (priceCents < cost) throw new AppError(422, "TIER_BELOW_COST", `${where} você paga ${money(cost)} por crédito nessa quantidade. Venda por esse valor ou mais.`);
    if (priceCents > cap) throw new AppError(422, "PRICE_ABOVE_MAX", `${where} o preço máximo na sua rede é ${money(cap)}.`);
    if (priceCents > last) throw new AppError(422, "TIER_TOO_EXPENSIVE", `${where} quem compra mais não pode pagar mais caro. Use até ${money(last)}.`);
    last = priceCents;
  }
}

/**
 * A revenda define o próprio lucro por crédito (`markup`) e as próprias faixas por quantidade (`tiers`) para quem está
 * abaixo. Só muda o que vier; null volta ao padrão da rede. Nunca passa do preço máximo.
 */
export async function saveSelling(partner, { markup, tiers }, actor) {
  const settings = await getPanelSettings(partner.ownerAdminId);
  if (!canBuyCredits(partner)) throw new AppError(403, "MASTER_REQUIRED", "Esta conta ainda não vende créditos.");
  if (isHouse(partner)) throw new AppError(422, "HOUSE_ACCOUNT", "Quem está abaixo de uma conta própria paga direto à DeltaTV.");
  if (!canSetPrice(partner, settings)) throw new AppError(403, "PRICE_LOCKED", "A mudança de preço não está liberada para a sua conta. Fale com quem administra a rede.");
  await sequelize.transaction(async (transaction) => {
    await partner.reload({ transaction, lock: transaction.LOCK.UPDATE });
    const old = partner.panelMarkup ?? {};
    const profit = markup === undefined ? (old.mode ? { mode: old.mode, value: old.value } : null) : markup;
    const own = tiers === undefined ? old.tiers ?? [] : tiers ?? [];
    const next = profit || own.length ? { ...(profit ?? {}), ...(own.length ? { tiers: own } : {}) } : null;
    const { chain, house } = await chainOf(partner, transaction);
    const buy = cascade(chain, settings, house);
    const cap = buy.capCents ?? PRICE_CEILING;
    if (markup && addMarkup(buy.base, markup) > cap) throw new AppError(422, "PRICE_ABOVE_MAX",
      cap <= buy.base ? `Você já compra pelo preço máximo da rede (${money(cap)}).` : `O preço máximo na sua rede é ${money(cap)}. O seu lucro pode ir até ${money(cap - buy.base)} por crédito.`);
    if (own.length) {
      const me = { ...chain[chain.length - 1], panelMarkup: profit };
      assertOwnTiers(own, buy, cascade([...chain.slice(0, -1), me, {}], settings, house), cap);
    }
    await partner.update({ panelMarkup: next }, { transaction });
    await audit({ actor, action: "revenda.price.markup", entityType: "partner", entityId: partner.id, metadata: { previous: old, markup: next }, transaction });
  });
  return (await creditPrices(partner, settings)).selling;
}

/** Regra de degraus coerente: lucro informado, com preço máximo, e máximo que não fica abaixo do que o topo paga. */
export function assertRule({ mode, value, maxCents }, { base, tiers = [] }, { needsCap = false } = {}) {
  if (mode !== "off" && !(value > 0)) throw new AppError(422, "STEP_VALUE_REQUIRED", "Informe o lucro por crédito de cada degrau.");
  if ((mode !== "off" || needsCap) && maxCents == null) throw new AppError(422, "MAX_PRICE_REQUIRED", "Informe o preço máximo do crédito: é a proteção para ele não subir demais na rede.");
  const highest = Math.max(base, ...tiers.map((t) => t.priceCents));
  if (maxCents != null && maxCents < highest) throw new AppError(422, "MAX_PRICE_TOO_LOW", `O preço máximo não pode ser menor que o valor do crédito (${money(highest)}).`);
}

/** Administração: libera (ou bloqueia) a conta para mexer no próprio lucro e define a regra da árvore de um Master do topo. */
export async function saveNetworkPrice(partner, { canPrice, rule, resetMarkup }, actor, transaction) {
  const settings = await getPanelSettings(partner.ownerAdminId, transaction);
  if (rule !== undefined && !isTopAccount(partner)) throw new AppError(422, "TOP_ONLY", "A regra de preços é definida na conta do topo e vale para todos abaixo dela.");
  const patch = { ...(canPrice === undefined ? {} : { panelCanPrice: canPrice }), ...(rule === undefined ? {} : { panelPriceRule: rule }), ...(resetMarkup ? { panelMarkup: null } : {}) };
  const { chain, house } = await chainOf(partner, transaction);
  const me = { ...chain[chain.length - 1], ...patch };
  const root = chain.length === 1 ? me : chain[0];
  const top = cascade([{ ...root, panelPriceRule: { mode: "off", value: 0, maxCents: null } }], settings);
  if (rule || canPrice) assertRule(priceRuleFor(root, settings, house), isHouse(partner) ? { base: settings.priceCents, tiers: settings.priceTiers } : top, { needsCap: canSetPrice(me, settings) });
  await partner.update(patch, { transaction });
  await audit({ actor, action: "revenda.account.network_price", entityType: "partner", entityId: partner.id, metadata: patch, transaction });
}

/** Valor combinado com uma conta também respeita o preço máximo da rede dela. */
export async function assertBelowMax(partner, transaction) {
  const settings = await getPanelSettings(partner.ownerAdminId, transaction);
  const { chain, house } = await chainOf(partner, transaction);
  const { maxCents } = priceRuleFor(chain[0], settings, house);
  const highest = Math.max(partner.panelPriceCents ?? 0, ...(partner.panelPriceTiers ?? []).map((t) => t.priceCents));
  if (maxCents != null && highest > maxCents) throw new AppError(422, "PRICE_ABOVE_MAX", `O preço máximo desta rede é ${money(maxCents)}. Aumente o máximo ou combine um valor menor.`);
}
