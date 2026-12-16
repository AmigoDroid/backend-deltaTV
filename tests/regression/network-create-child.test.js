import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Teste estático (sem banco): garante que a rota manual existe, é estrita e bloqueia impersonação.
const routes = readFileSync(new URL("../../src/modules/distribution/network.routes.js", import.meta.url), "utf8");
const service = readFileSync(new URL("../../src/modules/distribution/network.service.js", import.meta.url), "utf8");

test("rota POST /children existe, é .strict() e exige senha de 12+", () => {
  const i = routes.indexOf('partnerNetwork.post("/children",');
  assert.ok(i > 0);
  const block = routes.slice(i, i + 700);
  assert.match(block, /min\(12\)/);
  assert.match(block, /\.strict\(\)/);
  assert.match(block, /NO_IMPERSONATION/);
});
test("createChild respeita limites da rede e restringe recursos sensíveis", () => {
  const i = service.indexOf("export async function createChild");
  const block = service.slice(i, i + 2500);
  assert.match(block, /assertCanAddChild/);
  assert.match(block, /INVITED_RESELLER_RESTRICTED_RESOURCES/);
  assert.match(block, /EMAIL_IN_USE/);
});
