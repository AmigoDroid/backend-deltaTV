/** Regras puras do Painel de Revenda. Sem banco: usadas pelo serviço, pelas rotas e pelos testes. */
export const PANEL_DEFAULTS = Object.freeze({
  priceCents: 3000, // R$ 30,00 por mês: mesmo valor para Master, revenda e sub-revenda
  priceTiers: Object.freeze([]), // faixas: a partir de `min` créditos, cada um custa `priceCents`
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

/** Valor de cada crédito numa compra de `quantity`: vale a maior faixa alcançada. */
export function unitPriceFor(partner, settings, quantity) {
  const { base, tiers } = priceTableFor(partner, settings);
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
