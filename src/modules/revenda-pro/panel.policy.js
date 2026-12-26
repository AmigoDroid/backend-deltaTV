/** Regras puras do Painel de Revenda. Sem banco: usadas pelo serviço, pelas rotas e pelos testes. */
export const PANEL_DEFAULTS = Object.freeze({
  priceCents: 3000, // R$ 30,00 por mês: mesmo valor para Master, revenda e sub-revenda
  priceTiers: Object.freeze([]), // faixas: a partir de `min` créditos, cada um custa `priceCents`
  // Degraus: quanto o crédito sobe de uma revenda para a de baixo. "off" = mesmo preço para todos.
  stepMode: "off", // off | fixed (centavos) | percent (centésimos de %: 1250 = 12,5%)
  stepValue: 0,
  maxPriceCents: null, // proteção: nenhum crédito da rede passa deste valor
  resellerPricing: false, // a revenda pode trocar o próprio lucro (dá para liberar ou bloquear conta por conta)
  minCredits: 1, // compra mínima de créditos (quantidade); não vale para mensalidade nem renovação
  masterFeeCents: 3000, // mensalidade do painel: o valor que TODA revenda paga a quem está acima para renovar o próprio painel (no topo, à DeltaTV)
  trialDays: 3,
  trialClientLimit: 5,
  graceDays: 3,
  supportContact: "",
});

/** Valor do crédito desta conta: o combinado com ela ou, sem combinação, o padrão do painel. */
export const priceFor = (partner, settings) => partner.panelPriceCents ?? settings.priceCents;

/**
 * Tabela de crédito da conta: valor para 1 unidade e as faixas por quantidade. Quem tem algo combinado usa só o
 * combinado (preço e/ou faixas próprias); as faixas do padrão não passam por cima dele.
 */
export function priceTableFor(partner, settings) {
  const custom = partner.panelPriceCents != null || Boolean(partner.panelPriceTiers?.length);
  return { base: priceFor(partner, settings), tiers: (custom ? partner.panelPriceTiers : settings.priceTiers) ?? [] };
}

export const PRICE_CEILING = 1_000_000; // R$ 10.000,00: limite do sistema quando a rede não tem preço máximo

/** Soma o lucro de um degrau ao preço de quem vende. */
export const addMarkup = (cents, { mode, value }) => (mode === "fixed" ? cents + value : mode === "percent" ? Math.round(cents * (10_000 + value) / 10_000) : cents);
/** Esta revenda pode definir o próprio lucro? Vale o que foi decidido para ela; sem decisão, a regra da rede. */
export const canSetPrice = (partner, settings) => partner.panelCanPrice ?? Boolean(settings.resellerPricing);
/** Regra dos degraus que vale para a árvore de uma conta do topo: a própria dela, a da conta própria acima ou a da rede. */
export const priceRuleFor = (root, settings, house = null) => root.panelPriceRule ?? house?.panelPriceRule
  ?? { mode: settings.stepMode, value: settings.stepValue, maxCents: settings.maxPriceCents };

/**
 * Faixas que a própria revenda montou para quem está abaixo, junto com as da rede (na mesma quantidade vale a dela).
 * `cost` = o que ela paga: a faixa nunca sai por menos que isso, nem mais cara que comprar 1 crédito.
 */
function withOwnTiers({ base, tiers }, own, cost) {
  const mine = own.map((t) => ({ min: t.min, priceCents: Math.max(Math.min(t.priceCents, base), unitPriceOf(cost, t.min)) }));
  const rest = tiers.filter((t) => !mine.some((m) => m.min === t.min)).map((t) => {
    // Comprar mais não pode custar mais: a faixa da rede acompanha a faixa menor que a revenda baixou.
    const lower = mine.filter((m) => m.min < t.min).map((m) => m.priceCents);
    return { min: t.min, priceCents: Math.max(Math.min(t.priceCents, ...lower), unitPriceOf(cost, t.min)) };
  });
  return { base, tiers: [...mine, ...rest].sort((x, y) => x.min - y.min) };
}

/**
 * Quanto a última conta de `chain` paga por crédito. `chain` vai do topo (quem compra do admin/DeltaTV) até a conta.
 * Cada degrau soma o lucro de quem vende ao que ele próprio paga (as faixas por quantidade sobem junto) e nada passa do
 * preço máximo. Sem degraus nem lucro próprio, todos pagam a tabela da rede.
 */
export function cascade(chain, settings, house = null) {
  const rule = priceRuleFor(chain[0], settings, house);
  const cap = Math.min(rule.maxCents ?? PRICE_CEILING, PRICE_CEILING);
  const limit = ({ base, tiers }) => ({ base: Math.min(base, cap), tiers: tiers.map((t) => ({ min: t.min, priceCents: Math.min(t.priceCents, cap) })) });
  let table = limit(priceTableFor(chain[0], settings)), stepped = false;
  for (let i = 1; i < chain.length; i += 1) {
    const seller = chain[i - 1], account = chain[i];
    const own = canSetPrice(seller, settings) ? seller.panelMarkup : null;
    const markup = own?.mode ? own : rule.mode === "off" ? null : rule;
    let next;
    if (markup) {
      next = { base: addMarkup(table.base, markup), tiers: table.tiers.map((t) => ({ min: t.min, priceCents: addMarkup(t.priceCents, markup) })) };
      stepped = true;
    } else {
      next = { base: settings.priceCents, tiers: settings.priceTiers ?? [] };
      // Alguém acima já somou lucro: quem vende daqui para baixo não pode vender por menos do que pagou.
      if (stepped) next = { base: Math.max(next.base, table.base), tiers: next.tiers.map((t) => ({ min: t.min, priceCents: Math.max(t.priceCents, table.base) })) };
    }
    if (own?.tiers?.length) {
      next = withOwnTiers(next, own.tiers, table);
      stepped = true;
    }
    // Valor combinado com esta conta pela administração: passa por cima do degrau. Com lucro por degrau valendo, só as faixas
    // combinadas (sem preço de 1 crédito) não furam o degrau, e nenhum valor combinado faz quem vende perder dinheiro.
    if (account.panelPriceCents != null || account.panelPriceTiers?.length) {
      const floor = stepped ? (account.panelPriceCents != null ? table : next) : null;
      const least = (cents, quantity) => (floor ? Math.max(cents, unitPriceOf(floor, quantity)) : cents);
      next = { base: least(account.panelPriceCents ?? next.base, 1), tiers: (account.panelPriceTiers ?? []).map((t) => ({ min: t.min, priceCents: least(t.priceCents, t.min) })) };
    }
    table = limit(next);
  }
  return { ...table, rule, capCents: rule.maxCents ?? null };
}

/** Valor de cada crédito numa compra de `quantity`: vale a maior faixa alcançada. */
export function unitPriceOf({ base, tiers }, quantity) {
  return tiers.reduce((best, t) => (quantity >= t.min && t.min > best.min ? t : best), { min: 0, priceCents: base }).priceCents;
}

/** Master principal: está direto abaixo do admin/DeltaTV. Paga mensalidade em dinheiro, não com créditos. */
export const isTopAccount = (partner) => !partner.parentPartnerId;
/** Mensalidade do painel desta conta (o combinado com ela ou o padrão). Vale para qualquer degrau da rede. */
export const feeFor = (partner, settings) => partner.panelFeeCents ?? settings.masterFeeCents;

const DAY = 86_400_000;

/** Último instante em que o painel e os clientes funcionam. O teste não tem carência. */
export function accessEndsAt(partner) {
  const end = new Date(partner.endsAt);
  if (partner.panelPlan !== "paid") return end;
  return new Date(end.getTime() + Number(partner.panelGraceDays || 0) * DAY);
}

/** trial | active | grace | disabled */
export function panelState(partner, now = new Date()) {
  if (accessEndsAt(partner) <= now) return "disabled";
  if (partner.panelPlan === "trial") return "trial";
  return new Date(partner.endsAt) <= now ? "grace" : "active";
}

/** Só Master com painel pago (em dia ou na carência) renova, repassa e vende créditos. */
/** Comprar créditos: o Master principal sempre; quem está abaixo, depois de sair do teste (e sem bloqueio de criação). */
export const canBuyCredits = (partner) => partner.distributionRole === "master" && (isTopAccount(partner) || partner.panelPlan === "paid");

export const canManageNetwork = (partner, now = new Date()) =>
  partner.distributionRole === "master" && partner.panelPlan === "paid" &&
  partner.status === "active" && panelState(partner, now) !== "disabled";

/**
 * Convidar é grátis: quem está em teste (ainda no prazo) também tem link de convite e cadastra revendas em teste.
 * Crédito e painel pago só são exigidos para RENOVAR quem está abaixo (canManageNetwork).
 */
export const canInvite = (partner, now = new Date()) =>
  partner.distributionRole === "master" && ["trial", "paid"].includes(partner.panelPlan) &&
  partner.status === "active" && panelState(partner, now) !== "disabled";

/** Meses de calendário, sem estourar o fim do mês (31/jan + 1 = 28/fev). */
export function addCalendarMonths(date, months) {
  const base = new Date(date);
  const day = base.getUTCDate();
  const next = new Date(base);
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + months);
  next.setUTCDate(Math.min(day, new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate()));
  return next;
}

/** Em dia, carência ou teste: soma ao vencimento (a carência não vira dia grátis). Painel desativado: conta de agora. */
export function renewalEnd(partner, months, now = new Date()) {
  return addCalendarMonths(panelState(partner, now) === "disabled" ? now : partner.endsAt, months);
}

/** "Conta própria" do dono da plataforma: não paga mensalidade nem crédito; a rede dela paga pela DeltaTV. */
export const isHouse = (partner) => Boolean(partner?.revendaHouse);
