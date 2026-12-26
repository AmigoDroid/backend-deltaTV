import test from "node:test";
import assert from "node:assert/strict";
import { PANEL_DEFAULTS, accessEndsAt, panelState, canManageNetwork, renewalEnd, addCalendarMonths, cascade, unitPriceOf } from "../../src/modules/revenda-pro/panel.policy.js";

const now = new Date("2026-06-10T12:00:00Z");
const day = 86_400_000;
const paid = (days, extra = {}) => ({ panelPlan: "paid", panelGraceDays: 3, status: "active", distributionRole: "master", endsAt: new Date(now.getTime() + days * day), ...extra });

test("regras padrão do Painel de Revenda", () => {
  assert.deepEqual([PANEL_DEFAULTS.priceCents, PANEL_DEFAULTS.trialDays, PANEL_DEFAULTS.trialClientLimit, PANEL_DEFAULTS.graceDays], [3000, 3, 5, 3]);
});

test("plano vencido funciona por 3 dias e depois desativa", () => {
  assert.equal(panelState(paid(1), now), "active");
  assert.equal(panelState(paid(-2), now), "grace");
  assert.equal(panelState(paid(-3), now), "disabled");
  assert.equal(accessEndsAt(paid(0)).getTime(), now.getTime() + 3 * day);
});

test("teste grátis não tem carência nem cria revendas", () => {
  const trial = paid(1, { panelPlan: "trial" });
  assert.equal(panelState(trial, now), "trial");
  assert.equal(canManageNetwork(trial, now), false);
  assert.equal(panelState(paid(-0.01, { panelPlan: "trial" }), now), "disabled");
});

test("só Master ativo ou na carência gerencia a rede", () => {
  assert.equal(canManageNetwork(paid(1), now), true);
  assert.equal(canManageNetwork(paid(-2), now), true);
  assert.equal(canManageNetwork(paid(-4), now), false);
  assert.equal(canManageNetwork(paid(1, { distributionRole: "reseller" }), now), false);
  assert.equal(canManageNetwork(paid(1, { status: "blocked" }), now), false);
});

test("renovação soma ao vencimento; painel desativado conta a partir de agora", () => {
  assert.equal(renewalEnd(paid(-2), 1, now).toISOString(), "2026-07-08T12:00:00.000Z");
  assert.equal(renewalEnd(paid(-30), 1, now).toISOString(), "2026-07-10T12:00:00.000Z");
  assert.equal(addCalendarMonths("2026-01-31T00:00:00Z", 1).toISOString(), "2026-02-28T00:00:00.000Z");
});

test("convite e recebimento: dinheiro exige o titular da rede; webhook não confia no corpo", async () => {
  const { readFileSync } = await import("node:fs");
  const read = (file) => readFileSync(new URL(`../../src/modules/revenda-pro/${file}`, import.meta.url), "utf8");
  const admin = read("revenda-pro.admin.routes.js");
  assert.match(admin, /action === "payment" \|\| action === "decide"\) titular\(req\)/);
  assert.match(admin, /\["money", "sensitive", "legacy"\]\.includes\(action\)\) titular\(req\)/);
  assert.match(admin, /scopeOf: \(req\) => req\.networkOwnerId/); // o Admin nunca sai da própria rede
  assert.match(read("network.routes.js"), /svc\.webhookOrder\(req\.valid\.params\.id\)/);
  assert.match(read("network.service.js"), /info\.externalReference === order\.id && info\.amountCents === order\.amount_cents/);
});

/* ---------- Preço do crédito em degraus ---------- */
const net = (over = {}) => ({ ...PANEL_DEFAULTS, priceCents: 1000, ...over });
const steps = (settings, chain, house) => chain.map((_, i) => cascade(chain.slice(0, i + 1), settings, house).base);
const four = [{}, {}, {}, {}];

test("degraus desligados: todos pagam a tabela da rede, como sempre foi", () => {
  assert.deepEqual(steps(net(), four), [1000, 1000, 1000, 1000]);
  // valor combinado com o topo (acima ou abaixo do padrão) não muda o preço de quem está abaixo
  assert.deepEqual(steps(net(), [{ panelPriceCents: 700 }, {}, { panelPriceCents: 1500 }, {}]), [700, 1000, 1500, 1000]);
});
test("valor fixo soma em cada degrau e trava no preço máximo", () => {
  assert.deepEqual(steps(net({ stepMode: "fixed", stepValue: 200, maxPriceCents: 1300 }), four), [1000, 1200, 1300, 1300]);
});
test("porcentagem é sobre o que o degrau de cima pagou", () => {
  assert.deepEqual(steps(net({ stepMode: "percent", stepValue: 1000, maxPriceCents: 5000 }), four), [1000, 1100, 1210, 1331]);
});
test("faixas por quantidade sobem junto e também respeitam o máximo", () => {
  const t = cascade([{}, {}], net({ stepMode: "fixed", stepValue: 200, maxPriceCents: 1100, priceTiers: [{ min: 50, priceCents: 800 }] }));
  assert.deepEqual([unitPriceOf(t, 1), unitPriceOf(t, 49), unitPriceOf(t, 50)], [1100, 1100, 1000]);
});
test("lucro da própria revenda só vale se ela estiver liberada", () => {
  const own = { panelMarkup: { mode: "fixed", value: 500 } }; const s = net({ stepMode: "fixed", stepValue: 200, maxPriceCents: 9000 });
  assert.deepEqual(steps(s, [own, {}, {}]), [1000, 1200, 1400]);
  assert.deepEqual(steps(s, [{ ...own, panelCanPrice: true }, {}, {}]), [1000, 1500, 1700]);
  assert.deepEqual(steps({ ...s, resellerPricing: true }, [{ ...own, panelCanPrice: false }, {}]), [1000, 1200]);
  // sem degraus na rede: quem está abaixo de um preço já aumentado não vende com prejuízo
  assert.deepEqual(steps(net({ resellerPricing: true, maxPriceCents: 9000 }), [own, {}, {}]), [1000, 1500, 1500]);
});
test("regra da árvore de um Master passa na frente da regra da rede", () => {
  const s = net({ stepMode: "fixed", stepValue: 200, maxPriceCents: 9000 }); const rule = { mode: "percent", value: 5000, maxCents: 2000 };
  assert.deepEqual(steps(s, [{ panelPriceCents: 800, panelPriceRule: rule }, {}, {}, {}]), [800, 1200, 1800, 2000]);
  assert.deepEqual(steps(s, [{}, {}], { panelPriceRule: rule }), [1000, 1500]); // abaixo de uma conta própria vale a regra dela
});
test("faixa por quantidade nunca escapa do lucro do degrau", () => {
  const tiers = [{ min: 50, priceCents: 800 }]; const s = net({ stepMode: "fixed", stepValue: 200, maxPriceCents: 9000, priceTiers: tiers });
  const at = (chain, n, set = s) => unitPriceOf(cascade(chain, set), n);
  assert.deepEqual([[{}], [{}, {}], [{}, {}, {}]].map((c) => [at(c, 1), at(c, 50)]), [[1000, 800], [1200, 1000], [1400, 1200]]);
  // faixa combinada antiga, igual à original: vale o preço do degrau, não o original
  assert.equal(at([{}, { panelPriceTiers: tiers }], 50), 1000); assert.equal(at([{}, { panelPriceTiers: tiers }, {}], 50), 1200);
  // preço combinado (1 crédito e faixa): vale, mas quem vende não perde
  assert.deepEqual([1, 50].map((n) => at([{}, { panelPriceCents: 1100, panelPriceTiers: [{ min: 50, priceCents: 700 }] }], n)), [1100, 800]);
  assert.equal(at([{}, { panelPriceCents: 900 }], 1), 1000);
  // degraus desligados: o combinado vale como sempre
  assert.equal(at([{}, { panelPriceTiers: [{ min: 50, priceCents: 700 }] }], 50, net({ priceTiers: tiers })), 700);
});
test("faixas montadas pela revenda: somam às da rede, sem prejuízo e sem ficar mais caro comprar mais", () => {
  const s = net({ stepMode: "fixed", stepValue: 200, maxPriceCents: 9000, resellerPricing: true, priceTiers: [{ min: 50, priceCents: 800 }] });
  const at = (own, set = s) => { const t = cascade([{ panelMarkup: own }, {}], set); return [1, 29, 30, 50, 100].map((n) => unitPriceOf(t, n)); };
  assert.deepEqual(at(null), [1200, 1200, 1200, 1000, 1000]);
  assert.deepEqual(at({ tiers: [{ min: 30, priceCents: 1100 }, { min: 100, priceCents: 900 }] }), [1200, 1200, 1100, 1000, 900]); // lucro continua o da rede
  assert.deepEqual(at({ mode: "fixed", value: 500, tiers: [{ min: 50, priceCents: 1200 }] }), [1500, 1500, 1500, 1200, 1200]); // mesma quantidade: vale a dela
  assert.deepEqual(at({ tiers: [{ min: 30, priceCents: 1000 }, { min: 50, priceCents: 100 }] }), [1200, 1200, 1000, 800, 800]); // abaixo do custo: vende pelo custo
  assert.equal(at({ mode: "fixed", value: 600, tiers: [{ min: 30, priceCents: 1050 }] })[3], 1050); // faixa de 50 da rede (1400) acompanha a de 30
  assert.deepEqual(at({ tiers: [{ min: 30, priceCents: 1100 }] }, { ...s, resellerPricing: false }), [1200, 1200, 1200, 1000, 1000]); // sem liberação não vale
  // o degrau seguinte parte das faixas de quem vendeu para ele
  const t = cascade([{ panelMarkup: { tiers: [{ min: 30, priceCents: 1100 }] } }, {}, {}], s); assert.deepEqual([unitPriceOf(t, 1), unitPriceOf(t, 30)], [1400, 1300]);
});
