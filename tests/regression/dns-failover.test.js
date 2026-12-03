import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { xtreamApiUrl } from '../../src/modules/provider-monitor/url-utils.js';

test('a troca usa a conta da TV, aceita voltar à original e recusa uma reserva inválida', async () => {
  const context = vm.createContext({URL, Buffer, AbortSignal, console, process:{env:{PROVIDER_MONITOR_ENABLED:'true'}}});
  const providers = ['a', 'b'].map(id => ({id, status:'active', baseUrl:'https://'+id+'.test'}));
  const activation = {id:'tv', partnerId:'p', partnerCodeId:'code', providerId:'a'};
  const code = {id:'code', partnerId:'p', providerId:'a', status:'active'};
  const accounts = new Map([['a.test',1], ['b.test',1]]);
  const health = new Map([['a','down'], ['b','healthy']]);
  const probes = [];
  let selected = 'a', avoid = null;
  const sql = {query: async (query,{replacements}) => {
    if (query.startsWith('INSERT')) { avoid = replacements.provider; return [{requestedAt:'sample'}]; }
    if (query.startsWith('DELETE')) { avoid = null; return []; }
    return [{lastProviderId:selected, avoidProviderId:avoid}];
  }};
  const deps = {
    './active-route.service.js': {
      rememberSelectedProvider: async (_, id) => { selected = id; },
      selectedProviderForDevice: async () => selected
    },
    '../settings/platform-settings.service.js': {webActivationDefaults: async a => a},
    '../web/web-https.js': {webProvider: p => p},
    './url-utils.js': {xtreamApiUrl},
    './visibility.service.js': {freshnessWindowSeconds: async () => 180},
    'node:crypto': {createHash},
    '../../db/models/index.js': {
      Activation: {findByPk:async () => activation}, PartnerCode: {findByPk:async () => code},
      ProviderHealth: {findAll:async () => providers.map(({id}) =>
        ({providerId:id, state:health.get(id), lastCheckedAt:new Date()}))}
    },
    '../../db/sequelize.js': {sequelize:sql}, sequelize: {QueryTypes:{SELECT:'select'}},
    '../../shared/ssrf.js': {safeGet:async raw => {
      const url = new URL(raw);
      assert.equal(url.pathname,'/player_api.php');
      assert.equal(url.searchParams.get('username'),'viewer');
      assert.equal(url.searchParams.get('password'),'test');
      probes.push(url.hostname);
      return {statusCode:200, destroy(){}, async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({user_info:{auth:accounts.get(url.hostname),status:'Active'}}));
      }};
    }},
    './code-pool.service.js': {serversForCode:async () => providers},
    '../service-plans/plan.service.js': {getServicePlan:async () => ({features:{autoFailover:true}})},
    '../access/access.service.js': {checkActivation:async () => ({decision:{allowed:true}})},
    '../../shared/errors.js': {AppError:class extends Error { constructor(status,code){super(code);this.status=status;} }}
  };
  async function load(name) {
    const url = new URL('../../src/modules/provider-monitor/'+name,import.meta.url);
    const mod = new vm.SourceTextModule(readFileSync(url,'utf8'),{context});
    await mod.link(specifier => {
      const values = deps[specifier];
      assert.ok(values,specifier);
      return new vm.SyntheticModule(Object.keys(values),function(){
        for(const [key,value] of Object.entries(values)) this.setExport(key,value);
      },{context});
    });
    await mod.evaluate();
    return mod.namespace;
  }
  const resolver = await load('resolve.service.js');
  const resolve = () => resolver.resolveForActivation(activation, providers[0], {username:'viewer',password:'test'});
  deps['../xtream/xtream.service.js'] = {xtreamCredentialsOf:async () => {
    const route = await resolve();
    return {selectedProvider:route.provider, verifiedAlternative:route.verified};
  }};
  const device = await load('device-failover.service.js');

  // Queda detectada no monitor. A TV busca a configuração sem pedir failover manual.
  assert.equal((await resolve()).provider.id,'b');
  assert.deepEqual(probes,['b.test']);
  // A reserva cai e a original se recupera.
  health.set('b','down'); health.set('a','healthy'); resolver.clearResolutionCache();
  assert.equal((await device.requestDeviceFailover('tv')).accepted,true);
  assert.equal(selected,'a');
  assert.equal(probes.at(-1),'a.test');
  // Nenhuma reserva autenticada: preservar a última seleção e retirar a intenção recusada.
  avoid=null; health.set('a','down'); health.set('b','checking');
  accounts.set('b.test',0); resolver.clearResolutionCache();
  await assert.rejects(device.requestDeviceFailover('tv'),/ALTERNATIVE_UNVERIFIED/);
  assert.equal(selected,'a');
  assert.equal(avoid,null);
  assert.equal((await resolve()).provider,null);
});
