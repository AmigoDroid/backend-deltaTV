import test from "node:test";
import assert from "node:assert/strict";
import { PANEL_DEFAULTS, accessEndsAt, panelState, canManageNetwork, renewalEnd, addCalendarMonths } from "../../src/modules/revenda-pro/panel.policy.js";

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
