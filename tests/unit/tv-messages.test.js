import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { messageScope } from '../../src/modules/tv-messages/policy.js';

// Testa a implementação que está no ar: src/modules/tv-messages/routes.js + policy.js
// (montada em app.js em /api/v1/tv-messages e /api/v1/client/tv-messages).
const source = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const routes = () => source('../../src/modules/tv-messages/routes.js');

test('revenda só envia dentro do escopo da parceria autenticada', () => {
  assert.deepEqual(messageScope({ role: 'partner', partnerId: 'partner-1' }), { global: false, partner: 'partner-1' });
  assert.equal(messageScope({ role: 'partner' }), null); // sem parceria nunca vira acesso global
  assert.equal(messageScope({ role: 'support' }), null);
  assert.deepEqual(messageScope({ role: 'superadmin' }), { global: true, partner: null });
});
test('API do painel exige token e valida prévia de destinatários', () => {
  const src = routes();
  assert.match(src, /panelMessages\.use\(authenticate/);
  assert.match(src, /panelMessages\.get\('\/recipients'/);
  assert.match(src, /panelMessages\.post\('\/preview'/);
  assert.match(src, /panelMessages\.post\('\/:id\/cancel'/);
});
test('API do aparelho identifica a TV pelo token do aparelho e só entrega mensagens válidas', () => {
  const src = routes();
  assert.match(src, /clientMessages\.use\(requireDevice\(/);
  assert.match(src, /c\.cancelled_at IS NULL/);
  assert.match(src, /d\.read_at IS NULL/);
});
