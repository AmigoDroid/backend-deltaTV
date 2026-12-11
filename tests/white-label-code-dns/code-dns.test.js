// App white-label ligado a um código do parceiro: vínculo, seleção de DNS, failover, canal em tempo real.
// Banco: Postgres embarcado (PGlite + pglite-socket). Painéis Xtream: simulados trocando safeGet (anti-SSRF) por um falso.
// Rodar:  npm i --no-save --legacy-peer-deps @electric-sql/pglite-socket
//         NODE_ENV=test node --experimental-test-module-mocks --test tests/white-label-code-dns/code-dns.test.js
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

let pg;
try { pg = await import('@electric-sql/pglite-socket'); } catch { /* sem o pacote */ }
const skip = !pg ? 'instale @electric-sql/pglite-socket para rodar os testes de banco'
  : typeof mock.module !== 'function' ? 'rode com --experimental-test-module-mocks' : false;

// ---- painéis Xtream simulados -------------------------------------------------------------------------------
const SECRET_PASSWORD = 'senha-secreta-123';
const accounts = new Map(); // host -> Set("user:pass")
const offline = new Set();
const requested = [];
function fakeSafeGet(raw) {
  const url = new URL(raw);
  requested.push(url.hostname);
  if (offline.has(url.hostname)) return Promise.reject(new Error('ECONNREFUSED'));
  const ok = accounts.get(url.hostname)?.has(`${url.searchParams.get('username')}:${url.searchParams.get('password')}`);
  const body = Buffer.from(JSON.stringify({ user_info: { auth: ok ? 1 : 0, status: 'Active' } }));
  return Promise.resolve({ statusCode: 200, headers: {}, destroy() {}, resume() {},
    async *[Symbol.asyncIterator]() { yield body; } });
}

test('app white-label com código do parceiro', { skip, timeout: 120000 }, async (t) => {
  // Antes de qualquer import do src: config/env.js lê DATABASE_URL ao carregar.
  process.env.DATABASE_URL = 'postgres://postgres:postgres@127.0.0.1:55441/postgres';
  const realSsrf = await import('../../src/shared/ssrf.js');
  mock.module(new URL('../../src/shared/ssrf.js', import.meta.url).href,
    { namedExports: { ...realSsrf, safeGet: fakeSafeGet, assertPublicUrl: async () => {} } });

  const { PGlite } = await import('@electric-sql/pglite');
  const db = await PGlite.create();
  const server = new pg.PGLiteSocketServer({ db, port: 55441, host: '127.0.0.1', maxConnections: 6 });
  await server.start();
  process.env.DATABASE_URL = 'postgres://postgres:postgres@127.0.0.1:55441/postgres';
  process.env.PROVIDER_MONITOR_ENABLED = 'true';
  process.env.WL_CODE_DNS_ENABLED = 'true';
  const M = await import('../../src/db/models/index.js');
  const svc = await import('../../src/modules/white-label/white-label.service.js');
  const wlChannel = await import('../../src/realtime/white-label-channel.js');
  const channel = await import('../../src/realtime/device-channel.js');
  const { clearResolutionCache } = await import('../../src/modules/provider-monitor/resolve.service.js');
  const { invalidateServerPools } = await import('../../src/modules/provider-monitor/code-pool.service.js');
  const deviceWss = channel.createDeviceWebSocketServer();
  t.after(async () => { deviceWss.stop(); await M.sequelize.close(); await server.stop(); await db.close(); mock.restoreAll(); });

  await M.sequelize.sync(); // banco descartável; em produção a estrutura vem das migrations
  const q = (sql, replacements) => M.sequelize.query(sql, { replacements });
  // Mesmo SQL da migration 20270118000001 (sync não cria trigger nem tabelas sem modelo).
  await q(`CREATE OR REPLACE FUNCTION wl_app_code_same_partner() RETURNS trigger AS $$
    BEGIN
      IF NEW.partner_code_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM partner_codes c WHERE c.id = NEW.partner_code_id AND c.partner_id = NEW.partner_id) THEN
        RAISE EXCEPTION 'WL_CODE_PARTNER_MISMATCH' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await q(`CREATE TRIGGER trg_wl_app_code_same_partner BEFORE INSERT OR UPDATE OF partner_code_id, partner_id
    ON white_label_apps FOR EACH ROW EXECUTE FUNCTION wl_app_code_same_partner()`);
  await q(`CREATE TABLE white_label_provider_routes (wl_activation_id UUID PRIMARY KEY REFERENCES white_label_app_activations(id) ON DELETE CASCADE,
    provider_id UUID NOT NULL REFERENCES partner_providers(id) ON DELETE CASCADE, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  // Tabela sem modelo Sequelize, lida por getServicePlan (vem de migration em produção).
  await q(`CREATE TABLE IF NOT EXISTS partner_service_package_assignments (partner_id UUID PRIMARY KEY, package_snapshot JSONB, live_snapshot JSONB)`);
  await q(`CREATE TABLE IF NOT EXISTS code_dns_emergencies (code_id UUID PRIMARY KEY, provider_id UUID NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL, created_by UUID, created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now(), notified_at TIMESTAMPTZ)`);

  const when = { startsAt: new Date(Date.now() - 864e5), endsAt: new Date(Date.now() + 864e7) };
  const mkPartner = (name) => M.Partner.create({ name, slug: name, kind: 'content', status: 'active', ...when });
  await M.ServicePlanCatalog.create({ key: 'plan_failover', name: 'Failover', audience: 'partner', maxApps: 5, maxServers: 5, autoFailover: true, autoPriority: true });
  await M.ServicePlanCatalog.create({ key: 'plan_simples', name: 'Simples', audience: 'partner', maxApps: 5, maxServers: 1, autoFailover: false, autoPriority: false });
  const A = await mkPartner('parceiro-a'), B = await mkPartner('parceiro-b'), C = await mkPartner('parceiro-c');
  await M.PartnerServicePlan.create({ partnerId: A.id, tier: 'plan_failover' });
  await M.PartnerServicePlan.create({ partnerId: B.id, tier: 'plan_failover' });
  await M.PartnerServicePlan.create({ partnerId: C.id, tier: 'plan_simples' });
  const mkProvider = (partner, host, priority) => M.PartnerProvider.create({ partnerId: partner.id, name: host, baseUrl: `https://${host}`,
    playlistTemplate: `https://${host}/get.php`, priority, status: 'active' });
  const A1 = await mkProvider(A, 'a1.test', 0), A2 = await mkProvider(A, 'a2.test', 1);
  const B1 = await mkProvider(B, 'b1.test', 0);
  const C1 = await mkProvider(C, 'c1.test', 0), C2 = await mkProvider(C, 'c2.test', 1);
  const mkCode = async (partner, code, providers, extra = {}) => {
    const row = await M.PartnerCode.create({ partnerId: partner.id, code, label: code, status: 'active', providerId: providers[0].id, ...extra });
    for (const p of providers) await M.CodeServerPool.create({ codeId: row.id, providerId: p.id });
    return row;
  };
  const codeA = await mkCode(A, 'AAA111', [A1, A2]);
  const codeAOff = await mkCode(A, 'AAA000', [A1], { status: 'inactive' });
  const codeAOld = await mkCode(A, 'AAA999', [A1], { expiresAt: new Date(Date.now() - 1000) });
  const codeB = await mkCode(B, 'BBB111', [B1]);
  const codeC = await mkCode(C, 'CCC111', [C1, C2]);
  const health = async (provider, state, latencyMs = 50) => {
    await M.ProviderHealth.upsert({ providerId: provider.id, state, latencyMs, lastCheckedAt: new Date() });
    clearResolutionCache(); invalidateServerPools();
  };
  for (const p of [A1, A2, B1, C1, C2]) await health(p, 'healthy', p === A2 ? 90 : 40);
  for (const host of ['a1.test', 'a2.test', 'c1.test', 'c2.test']) accounts.set(host, new Set([`cliente:${SECRET_PASSWORD}`]));

  const superadmin = { type: 'admin', id: null, role: 'superadmin', ip: '10.0.0.1' };
  const partnerActor = (p) => ({ type: 'partner', id: null, role: 'partner', partnerId: p.id, ip: '10.0.0.9' });
  const code = (promise) => promise.then(() => 'ok', e => e.code ?? e.message);
  const appId = async (key) => (await M.WhiteLabelApp.findOne({ where: { appKey: key } })).id;
  const login = (key, inst = 'i'.repeat(24), password = SECRET_PASSWORD) =>
    svc.activateByXtream(key, { installationId: inst, username: 'cliente', password, platform: 'roku' });

  await svc.appHello('app-parceiro-a', { platform: 'roku', appName: 'App A' });
  await svc.appHello('app-pendente', { platform: 'roku' });
  await svc.authorizeApp(await appId('app-parceiro-a'), { partnerId: A.id, overridePlan: true, planType: 'unlimited', billingExempt: true, monthlyFeeCents: 0 }, superadmin);

  await t.test('vínculo app→código: só o parceiro dono, só código ativo DELE', async () => {
    const id = await appId('app-parceiro-a');
    assert.equal(await code(svc.setAppCode(id, B.id, codeB.id, partnerActor(B))), 'NOT_FOUND');      // B não enxerga o app de A
    assert.equal(await code(svc.setAppCode(id, A.id, codeB.id, partnerActor(A))), 'INVALID_APP_CODE'); // código de outro parceiro
    assert.equal(await code(svc.setAppCode(id, A.id, codeAOff.id, partnerActor(A))), 'CODE_INACTIVE');
    assert.equal(await code(svc.setAppCode(id, A.id, codeAOld.id, partnerActor(A))), 'CODE_INACTIVE');
    assert.equal(await code(svc.setAppCode(id, null, codeA.id, superadmin)), 'PARTNER_ONLY');         // superadmin não escolhe código
    assert.equal((await M.WhiteLabelApp.findByPk(id)).partnerCodeId, null);                             // nada mudou
    const pendingId = await appId('app-pendente');
    assert.equal(await code(svc.setAppCode(pendingId, A.id, codeA.id, partnerActor(A))), 'NOT_FOUND'); // pendente não tem dono
    const ok = await svc.setAppCode(id, A.id, codeA.id, partnerActor(A));
    assert.equal(ok.partnerCodeId, codeA.id);
    assert.equal(ok.partnerCode.code, 'AAA111');
    const opts = await svc.listAppCodeOptions(id, A.id);
    assert.deepEqual(opts.codes.map(c => c.code).sort(), ['AAA111']);                                    // só ativos e válidos, só de A
    assert.equal(opts.codes[0].servers, 2); assert.equal(opts.codes[0].appsUsing, 1);
  });

  await t.test('banco recusa código de outro parceiro mesmo se o serviço for contornado', async () => {
    await assert.rejects(q('UPDATE white_label_apps SET partner_code_id=:c WHERE app_key=\'app-parceiro-a\'', { c: codeB.id }), /WL_CODE_PARTNER_MISMATCH/);
  });

  let session, firstActivation;
  await t.test('login só com usuário e senha usa o pool do código e grava a rota', async () => {
    assert.equal(await code(login('app-parceiro-a', 'i'.repeat(24), 'errada')), 'XTREAM_INVALID');
    const r = await login('app-parceiro-a');
    assert.equal(r.routeMode, 'code');
    assert.equal(r.selectedProviderId, A1.id);
    assert.equal(r.selectedBaseUrl, 'https://a1.test');
    assert.deepEqual(r.servers.map(s => s.providerId), [A1.id, A2.id]);
    session = r.sessionToken; firstActivation = r.activation.id;
    const [[row]] = await q('SELECT provider_id FROM white_label_provider_routes WHERE wl_activation_id=:id', { id: firstActivation });
    assert.equal(row.provider_id, A1.id);
    const s = await svc.validateAppSession('app-parceiro-a', session);
    assert.deepEqual(s.route, { mode: 'code', providerId: A1.id, baseUrl: 'https://a1.test' });
  });

  await t.test('canal em tempo real: peer somente-avisos recebe só DNS do próprio parceiro', async () => {
    const httpServer = http.createServer();
    httpServer.on('upgrade', (req, socket, head) => deviceWss.handleUpgrade(req, socket, head));
    await new Promise(r => httpServer.listen(0, '127.0.0.1', r));
    t.after(() => httpServer.close());
    const { WebSocket } = await import('ws');
    const ws = new WebSocket(`ws://127.0.0.1:${httpServer.address().port}/ws/device`);
    const inbox = [];
    let waiter = null;
    ws.on('message', (b) => { inbox.push(JSON.parse(String(b))); waiter?.(); });
    const next = (pred, ms = 1500) => new Promise((resolve) => {
      const check = () => { const i = inbox.findIndex(pred); if (i >= 0) { const [m] = inbox.splice(i, 1); waiter = null; resolve(m); return true; } return false; };
      if (check()) return;
      const timer = setTimeout(() => { waiter = null; resolve(null); }, ms);
      waiter = () => { if (check()) clearTimeout(timer); };
    });
    await new Promise(r => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'auth', mode: 'wl', appkey: 'app-parceiro-a', token: session, build: '1' }));
    assert.ok(await next(m => m.type === 'ready'));
    assert.ok(await next(m => m.topic === 'reconnect'));
    channel.broadcastDeviceHint({ topic: 'dns-failover', partnerId: B.id, providerId: B1.id }, false);
    channel.broadcastDeviceHint({ topic: 'remote-command', activationId: firstActivation }, false);
    channel.broadcastDeviceHint({ topic: 'devices', partnerId: A.id }, false);
    channel.broadcastDeviceHint({ topic: 'dns-emergency', partnerId: A.id, codeId: codeB.id, message: 'x' }, false);
    channel.broadcastDeviceHint({ topic: 'dns-failover', partnerId: A.id, providerId: A1.id }, false);
    const hint = await next(m => m.type === 'check-status' && m.topic === 'dns-failover');
    assert.equal(hint.providerId, A1.id);
    assert.equal(inbox.length, 0, `não deveria receber: ${JSON.stringify(inbox)}`);
    channel.broadcastDeviceHint({ topic: 'dns-emergency', partnerId: A.id, codeId: codeA.id, message: 'troca' }, false);
    assert.ok(await next(m => m.topic === 'dns-emergency'));
    // Ação de TV legada (telemetria/listas) derruba o peer white-label.
    const closed = new Promise(r => ws.on('close', (c) => r(c)));
    ws.send(JSON.stringify({ type: 'telemetry', payload: {} }));
    assert.equal(await closed, 1008);
  });

  await t.test('long-poll do app white-label (Roku sem WSS)', async () => {
    const poll = async (since, token = session) => {
      let status = 200, body;
      const req = { get: (h) => ({ authorization: `Bearer ${token}`, 'x-client-kind': 'wl' })[h.toLowerCase()], query: { since: String(since), appKey: 'app-parceiro-a' }, ip: '127.0.0.1' };
      const res = { status(s) { status = s; return this; }, set() { return this; }, json(v) { body = v; return this; } };
      await channel.legacyPoll(req, res);
      return { status, body };
    };
    const cursor = channel.currentSequence();
    channel.broadcastDeviceHint({ topic: 'tv-messages', activationId: firstActivation }, false);
    channel.broadcastDeviceHint({ topic: 'dns-failover', partnerId: A.id, providerId: A2.id }, false);
    const r = await poll(cursor);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.hints.map(h => h.topic), ['dns-failover']);
    assert.equal((await poll(cursor, 'token.invalido.x')).status, 401);
  });

  await t.test('queda do DNS atual: rota nova autentica a conta; mede o tempo do lado do servidor', async () => {
    const started = process.hrtime.bigint();
    offline.add('a1.test'); await health(A1, 'down');           // o monitor marcou down
    channel.broadcastDeviceHint({ topic: 'dns-failover', partnerId: A.id, providerId: A1.id }, false); // gatilho existente
    const r = await svc.routeForSession('app-parceiro-a', { sessionToken: session, username: 'cliente', password: SECRET_PASSWORD });
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(r.providerId, A2.id); assert.equal(r.baseUrl, 'https://a2.test'); assert.equal(r.changed, true);
    t.diagnostic(`aviso→rota nova (servidor, banco embarcado, painéis simulados): ${ms.toFixed(1)} ms`);
    const s = await svc.validateAppSession('app-parceiro-a', session);
    assert.equal(s.route.providerId, A2.id);
    // DNS atual cai e a conta NÃO autentica na reserva: não troca para ela (erro, rota mantida).
    offline.delete('a1.test'); await health(A1, 'healthy', 40);
    offline.add('a2.test'); await health(A2, 'down');
    assert.equal(await code(svc.routeForSession('app-parceiro-a', { sessionToken: session, username: 'cliente', password: 'outra' })), 'XTREAM_UNAVAILABLE'); // 503: o app NÃO apaga o login durante a queda
    assert.equal((await svc.validateAppSession('app-parceiro-a', session)).route.providerId, A2.id);
    offline.delete('a2.test'); await health(A2, 'healthy', 90);
  });

  await t.test('app relata falha do DNS atual: servidor evita esse DNS só nesta escolha', async () => {
    const r = await svc.routeForSession('app-parceiro-a', { sessionToken: session, username: 'cliente', password: SECRET_PASSWORD, reportFailed: true });
    assert.equal(r.providerId, A1.id);
  });

  await t.test('emergência de DNS do código também move o app', async () => {
    await q(`INSERT INTO code_dns_emergencies (code_id,provider_id,expires_at) VALUES (:c,:p,now()+interval '1 hour')`, { c: codeA.id, p: A2.id });
    clearResolutionCache();
    const r = await svc.routeForSession('app-parceiro-a', { sessionToken: session, username: 'cliente', password: SECRET_PASSWORD });
    assert.equal(r.providerId, A2.id);
    await q('DELETE FROM code_dns_emergencies');
  });

  await t.test('plano sem autoFailover preserva o DNS original (igual ao legado)', async () => {
    await svc.appHello('app-parceiro-c', { platform: 'roku' });
    const id = await appId('app-parceiro-c');
    await svc.authorizeApp(id, { partnerId: C.id, overridePlan: true, planType: 'unlimited', billingExempt: true, monthlyFeeCents: 0 }, superadmin);
    await svc.setAppCode(id, C.id, codeC.id, partnerActor(C));
    const r = await login('app-parceiro-c', 'c'.repeat(24));
    assert.equal(r.selectedProviderId, C1.id);
    offline.add('c1.test'); await health(C1, 'down');
    const again = await svc.routeForSession('app-parceiro-c', { sessionToken: r.sessionToken, username: 'cliente', password: SECRET_PASSWORD });
    assert.equal(again.providerId, C1.id); assert.equal(again.changed, false);
    offline.delete('c1.test');
  });

  await t.test('app sem código continua com a lista própria; flag desligada volta ao comportamento antigo', async () => {
    await svc.appHello('app-sem-codigo', { platform: 'roku' });
    const id = await appId('app-sem-codigo');
    await svc.authorizeApp(id, { partnerId: A.id, overridePlan: true, planType: 'unlimited', billingExempt: true, monthlyFeeCents: 0 }, superadmin);
    await M.WhiteLabelAppServer.create({ appId: id, name: 'propria', baseUrl: 'https://a2.test', priority: 0, status: 'active' });
    const r = await login('app-sem-codigo', 's'.repeat(24));
    assert.equal(r.routeMode, 'servers'); assert.equal(r.selectedProviderId, null); assert.equal(r.selectedBaseUrl, 'https://a2.test');
    assert.deepEqual(r.servers, [{ name: 'propria', baseUrl: 'https://a2.test' }]);
    assert.equal((await svc.validateAppSession('app-sem-codigo', r.sessionToken)).route.mode, 'servers');
    await assert.rejects(wlChannel.authorizeWhiteLabelPeer(r.sessionToken, 'app-sem-codigo'));     // sem código: sem canal
    process.env.WL_CODE_DNS_ENABLED = 'false';
    assert.equal(await code(login('app-parceiro-a', 'z'.repeat(24))), 'NO_SERVERS');                 // usa a lista própria (vazia)
    process.env.WL_CODE_DNS_ENABLED = 'true';
  });

  await t.test('app suspenso ou instalação revogada: sem rota e sem canal', async () => {
    const peer = await wlChannel.authorizeWhiteLabelPeer(session, 'app-parceiro-a');
    assert.equal(peer.codeId, codeA.id); assert.equal(peer.kind, 'wl');
    const app = await M.WhiteLabelApp.findOne({ where: { appKey: 'app-parceiro-a' } });
    await app.update({ status: 'suspended' });
    assert.equal(await code(svc.routeForSession('app-parceiro-a', { sessionToken: session, username: 'cliente', password: SECRET_PASSWORD })), 'APP_SUBSCRIPTION_INACTIVE');
    await assert.rejects(wlChannel.authorizeWhiteLabelPeer(session, 'app-parceiro-a'));
    assert.equal((await wlChannel.recheckWhiteLabelPeers([peer])).get(peer).ok, false);
    await app.update({ status: 'active' });
    await svc.setAppCode(app.id, A.id, null, partnerActor(A));                                       // parceiro remove o código
    assert.equal((await wlChannel.recheckWhiteLabelPeers([peer])).get(peer).ok, false);
    await svc.setAppCode(app.id, A.id, codeA.id, partnerActor(A));
    await M.WhiteLabelAppActivation.update({ status: 'revoked' }, { where: { id: firstActivation } });
    assert.equal((await wlChannel.recheckWhiteLabelPeers([peer])).get(peer).ok, false);
    assert.equal(await code(svc.routeForSession('app-parceiro-a', { sessionToken: session, username: 'cliente', password: SECRET_PASSWORD })), 'DEVICE_REVOKED');
  });

  await t.test('credenciais do cliente não ficam no banco nem na auditoria', async () => {
    const tables = ['audit_logs', 'white_label_apps', 'white_label_app_activations', 'white_label_provider_routes', 'white_label_app_servers'];
    for (const table of tables) {
      const [rows] = await q(`SELECT * FROM ${table}`);
      assert.doesNotMatch(JSON.stringify(rows), new RegExp(SECRET_PASSWORD), table);
    }
    const [audits] = await q(`SELECT action FROM audit_logs WHERE action='white-label.code.set'`);
    assert.ok(audits.length >= 1);
  });
});
