// Autorização de apps white-label: app pendente -> superadmin autoriza -> regra de plano (com bypass do superadmin).
// Usa Postgres embarcado (PGlite + pglite-socket). Se o pacote de teste não estiver instalado, os testes de banco são pulados:
//   npm i --no-save --legacy-peer-deps @electric-sql/pglite-socket
import test from 'node:test';
import assert from 'node:assert/strict';
import { effectiveAppState } from '../../src/modules/white-label/white-label.rules.js';

test('estado efetivo: pendente/recusado não dependem de parceiro; billingExempt dispensa mensalidade', () => {
  assert.equal(effectiveAppState({ status: 'pending' }, undefined), 'pending');
  assert.equal(effectiveAppState({ status: 'rejected' }, 'active'), 'rejected');
  assert.equal(effectiveAppState({ status: 'active', paidThrough: null }, 'active'), 'payment_required');
  assert.equal(effectiveAppState({ status: 'active', paidThrough: null, billingExempt: true }, 'active'), 'active');
  assert.equal(effectiveAppState({ status: 'active', billingExempt: true }, 'suspended'), 'owner_inactive');
});

let pg;
try { pg = await import('@electric-sql/pglite-socket'); } catch { /* sem o pacote */ }
const skip = pg ? false : 'instale @electric-sql/pglite-socket para rodar os testes de banco';

test('fluxo completo no banco', { skip }, async (t) => {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = await PGlite.create();
  const server = new pg.PGLiteSocketServer({ db, port: 55433, host: '127.0.0.1', maxConnections: 4 });
  await server.start();
  process.env.DATABASE_URL = 'postgres://postgres:postgres@127.0.0.1:55433/postgres';
  process.env.NODE_ENV = 'test';
  const M = await import('../../src/db/models/index.js');
  const svc = await import('../../src/modules/white-label/white-label.service.js');
  const { assertPlanStillIncludesApps } = await import('../../src/modules/white-label/app-plan.js');
  t.after(async () => { await M.sequelize.close(); await server.stop(); await db.close(); });

  await M.sequelize.sync(); // só neste banco de teste descartável (em produção a estrutura vem das migrations)

  const when = { startsAt: new Date(Date.now() - 864e5), endsAt: new Date(Date.now() + 864e7) };
  const mk = (name, kind = 'content') => M.Partner.create({ name, slug: name, kind, status: 'active', ...when });
  const noApps = await mk('sem-app'), oneApp = await mk('um-app'), downgrade = await mk('rebaixado');
  await M.ServicePlanCatalog.create({ key: 'partner_professional', name: 'Prof', audience: 'partner', maxApps: 0 });
  await M.ServicePlanCatalog.create({ key: 'plan_com_app', name: 'Com app', audience: 'partner', maxApps: 1 });
  await M.PartnerServicePlan.create({ partnerId: oneApp.id, tier: 'plan_com_app' });
  await M.PartnerServicePlan.create({ partnerId: downgrade.id, tier: 'plan_com_app' });

  const superadmin = { type: 'admin', id: null, role: 'superadmin', ip: '10.0.0.1' };
  const notSuper = { type: 'admin', id: null, role: 'admin', ip: '10.0.0.2' };
  const code = async (promise) => promise.then(() => 'ok', e => e.code);

  await t.test('app desconhecido vira pendente uma única vez e não consegue logar', async () => {
    const a = await svc.appHello('meu-app-tv', { platform: 'androidtv', ip: '1.2.3.4', appName: 'Meu App' });
    assert.equal(a.state, 'pending'); assert.equal(a.authorized, false);
    await svc.appHello('meu-app-tv', { platform: 'androidtv', ip: '1.2.3.4' });
    assert.equal(await M.WhiteLabelApp.count({ where: { appKey: 'meu-app-tv' } }), 1);
    assert.deepEqual(await svc.pendingCount(), { count: 1 });
    const row = await M.WhiteLabelApp.findOne({ where: { appKey: 'meu-app-tv' } });
    assert.equal(row.partnerId, null); assert.equal(row.name, 'Meu App'); assert.equal(row.firstSeenIp, '1.2.3.4');
    assert.equal(await code(svc.activateByXtream('meu-app-tv', { installationId: 'x'.repeat(20), username: 'u', password: 'p', platform: 'androidtv' })), 'APP_PENDING_AUTHORIZATION');
  });

  await t.test('activate em appKey desconhecido também registra o pendente', async () => {
    assert.equal(await code(svc.activateByXtream('app-sem-hello', { installationId: 'y'.repeat(20), username: 'u', password: 'p', platform: 'lg' })), 'APP_PENDING_AUTHORIZATION');
    assert.equal(await M.WhiteLabelApp.count({ where: { appKey: 'app-sem-hello', status: 'pending' } }), 1);
  });

  const id = async (key) => (await M.WhiteLabelApp.findOne({ where: { appKey: key } })).id;

  await t.test('plano sem app: bloqueia a autorização, e o app continua pendente', async () => {
    assert.equal(await code(svc.authorizeApp(await id('meu-app-tv'), { partnerId: noApps.id, planType: 'unlimited', billingExempt: true, monthlyFeeCents: 0 }, superadmin)), 'APP_PLAN_NOT_SUPPORTED');
    assert.equal((await M.WhiteLabelApp.findOne({ where: { appKey: 'meu-app-tv' } })).status, 'pending');
  });

  await t.test('quem não é superadmin não usa o override', async () => {
    assert.equal(await code(svc.authorizeApp(await id('meu-app-tv'), { partnerId: noApps.id, overridePlan: true, planType: 'unlimited', billingExempt: true, monthlyFeeCents: 0 }, notSuper)), 'OVERRIDE_SUPERADMIN_ONLY');
  });

  await t.test('superadmin passa por cima do plano; app roda sem mensalidade e sem DNS ainda', async () => {
    const r = await svc.authorizeApp(await id('meu-app-tv'), { partnerId: noApps.id, overridePlan: true, planType: 'unlimited', billingExempt: true, monthlyFeeCents: 0 }, superadmin);
    assert.equal(r.status, 'active'); assert.equal(r.planOverride, true);
    const h = await svc.appHello('meu-app-tv', {});
    assert.equal(h.state, 'active'); assert.equal(h.hasServers, false);
    assert.equal(await code(svc.activateByXtream('meu-app-tv', { installationId: 'z'.repeat(20), username: 'u', password: 'p', platform: 'lg' })), 'NO_SERVERS');
    await assertPlanStillIncludesApps(await M.WhiteLabelApp.findOne({ where: { appKey: 'meu-app-tv' } })); // override: não lança
  });

  await t.test('plano com 1 vaga: o primeiro app entra, o segundo é barrado, e o override do superadmin libera', async () => {
    await svc.appHello('app-dois', {}); await svc.appHello('app-tres', {});
    const base = { partnerId: oneApp.id, planType: 'unlimited', billingExempt: true, monthlyFeeCents: 0 };
    assert.equal(await code(svc.authorizeApp(await id('app-dois'), base, superadmin)), 'ok');
    assert.equal(await code(svc.authorizeApp(await id('app-tres'), base, superadmin)), 'APP_PLAN_NOT_SUPPORTED');
    assert.equal(await code(svc.authorizeApp(await id('app-tres'), { ...base, overridePlan: true }, superadmin)), 'ok');
    // o app liberado por override não ocupa vaga: continua 1/1
    const { effectiveAppSlots } = await import('../../src/modules/client-apps/app-entitlement.js');
    assert.deepEqual(await effectiveAppSlots(oneApp.id), { included: 1, used: 1, available: 0, plan: 'Com app' });
  });

  await t.test('rebaixar o plano depois: app sem override é bloqueado em tempo de execução; com override continua', async () => {
    await svc.appHello('app-quatro', {});
    await svc.authorizeApp(await id('app-quatro'), { partnerId: downgrade.id, planType: 'unlimited', billingExempt: true, monthlyFeeCents: 0 }, superadmin);
    const app = await M.WhiteLabelApp.findOne({ where: { appKey: 'app-quatro' } });
    await assertPlanStillIncludesApps(app); // plano ainda inclui
    await M.PartnerServicePlan.update({ tier: 'partner_professional' }, { where: { partnerId: downgrade.id } });
    await assert.rejects(assertPlanStillIncludesApps(app), { code: 'APP_PLAN_NOT_SUPPORTED' });
    await app.update({ planOverride: true });
    await assertPlanStillIncludesApps(app);
  });

  await t.test('recusar e reautorizar', async () => {
    await svc.appHello('app-recusado', {});
    await svc.rejectApp(await id('app-recusado'), superadmin);
    assert.equal((await svc.appHello('app-recusado', {})).state, 'rejected');
    assert.equal(await code(svc.activateByXtream('app-recusado', { installationId: 'w'.repeat(20), username: 'u', password: 'p', platform: 'web' })), 'APP_REJECTED');
    assert.equal(await code(svc.rejectApp(await id('meu-app-tv'), superadmin)), 'APP_NOT_PENDING');
  });

  await t.test('chave de registro: sem ela, appKey novo se comporta como inexistente', async () => {
    process.env.WL_REGISTRATION_KEY = 'segredo-do-app';
    assert.equal(await code(svc.appHello('app-intruso', { registrationKey: 'errada' })), 'NOT_FOUND');
    assert.equal(await M.WhiteLabelApp.count({ where: { appKey: 'app-intruso' } }), 0);
    assert.equal((await svc.appHello('app-legitimo', { registrationKey: 'segredo-do-app' })).state, 'pending');
    delete process.env.WL_REGISTRATION_KEY;
  });

  await t.test('limite de pendentes', async () => {
    process.env.WL_MAX_PENDING_APPS = String(await M.WhiteLabelApp.count({ where: { status: 'pending' } }));
    assert.equal(await code(svc.appHello('app-excedente', {})), 'TOO_MANY_PENDING_APPS');
    delete process.env.WL_MAX_PENDING_APPS;
  });

  await t.test('lista principal esconde pendentes; aba pendentes mostra', async () => {
    const main = await svc.listApps({ page: 1, pageSize: 50 });
    assert.ok(main.data.every(a => !['pending', 'rejected'].includes(a.status)));
    const pending = await svc.listApps({ page: 1, pageSize: 50, status: 'pending' });
    assert.ok(pending.data.length >= 1 && pending.data.every(a => a.status === 'pending'));
  });
});
