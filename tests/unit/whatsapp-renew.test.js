import test from "node:test";
import assert from "node:assert/strict";
import { samePhone, planOptions } from "../../src/modules/whatsapp/renew.service.js";
import { jidOf } from "../../src/modules/whatsapp/send.js";

test("renovação: acha o cliente pelo número com ou sem 55, com ou sem o 9", () => {
  assert.ok(samePhone("5585988220145", "(85) 98822-0145"));
  assert.ok(samePhone("558588220145", "(85) 98822-0145"));
  assert.ok(!samePhone("5511988220145", "(85) 98822-0145")); // DDD diferente
  assert.ok(!samePhone("5585988220146", "(85) 98822-0145"));
  assert.equal(jidOf("(85) 98822-0145"), "5585988220145@s.whatsapp.net");
  assert.equal(jidOf("123"), null);
});

test("renovação: planos vêm da tabela da revenda; sem tabela, 1 mês pelo valor da ficha", () => {
  assert.deepEqual(planOptions({ prices: { 1: 3500, 3: 9900, 6: 0 } }, null), [{ months: 1, cents: 3500 }, { months: 3, cents: 9900 }]);
  assert.deepEqual(planOptions({ prices: {} }, { priceCents: 3000 }), [{ months: 1, cents: 3000 }]);
  assert.deepEqual(planOptions({ prices: {} }, { priceCents: null }), []);
});

test("InfinitePay: InfiniteTag aceita com ou sem $ e recusa formato estranho", async () => {
  const { cleanHandle, validHandle } = await import("../../src/modules/whatsapp/infinitepay.client.js");
  assert.equal(cleanHandle("$LojaTeste"), "lojateste");
  assert.ok(validHandle("$minha_loja"));
  assert.ok(!validHandle("minha loja"));
  assert.ok(!validHandle("https://x"));
});
