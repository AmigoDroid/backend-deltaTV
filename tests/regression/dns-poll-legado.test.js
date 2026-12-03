import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('poll legado recupera a queda após perda do evento sem misturar parcerias', async () => {
  let now = Date.now(), reads = 0, rows = [], duringRead;
  class Clock extends Date { static now() { return now; } }
  const context = vm.createContext({ Date: Clock, console, process:{env:{PROVIDER_MONITOR_ENABLED:'true'}} });
  const noop = () => {};
  const mocks = {
    ws:{WebSocket:{},WebSocketServer:{}}, sequelize:{Op:{},QueryTypes:{SELECT:'select'}},
    '../db/models/index.js':{
      Activation:{findByPk:async id => ({id,deviceId:id,partnerId:id === 'foreign' ? 'other' : 'partner'})},
      DeviceSession:{findByPk:async id => ({activationId:id,expiresAt:now+600000})},
      sequelize:{query:async () => { reads++; duringRead?.(); return rows; }}
    },
    '../shared/crypto.js':{verifyJwt:id => ({sid:id,aid:id,exp:now/1000+600})},
    '../modules/connection-audit/service.js':{observe:noop,ipFamily:noop},
    '../modules/connection-audit/routes.js':{telemetrySchema:{}},
    '../modules/devices/presence.js':{touchDevice:noop}, '../config/env.js':{env:{}},
    './change-bus.js':{publishDeviceChange:noop}, './live-snapshot.js':{deviceOnline:noop,livePlayback:noop},
    'node:net':{isIP:noop}, './device-actions.service.js':{normalizeDeviceAction:noop,validDeviceAction:noop,
      syncDeviceLists:noop,executeDeviceAction:noop}
  };
  const mod = new vm.SourceTextModule(readFileSync(new URL('../../src/realtime/device-channel.js',import.meta.url),'utf8'),{context});
  await mod.link(name => new vm.SyntheticModule(Object.keys(mocks[name]),function(){
    for(const [key,value] of Object.entries(mocks[name])) this.setExport(key,value);
  },{context}));
  await mod.evaluate();
  const channel = mod.namespace;
  async function poll(id, since) {
    let body;
    const res = {set(){return this;},json(value){body=value;}};
    await channel.legacyPoll({get:()=> 'Bearer '+id,query:{since},ip:'127.0.0.1'},res);
    return body;
  }
  const cursor = channel.currentSequence();
  const viewers = ['one','two','three','four'];
  await Promise.all(viewers.map(id => poll(id,cursor)));
  assert.equal(reads,1);
  rows = [{partnerId:'partner',id:'A'}];
  // A queda aconteceu entre polls. A primeira TV recebe o aviso da memória.
  channel.broadcastDeviceHint({topic:'dns-failover',partnerId:'partner',providerId:'A'},false);
  const first = await poll('one',cursor);
  assert.equal(first.hints[0].providerId,'A');
  // Cursor já avançou (outra instância PM2). Só o estado no banco indica a queda.
  now += 11000;
  duringRead = () => channel.broadcastDeviceHint({topic:'remote-command',activationId:'one'},false);
  const results = await Promise.all(viewers.map(id => poll(id,first.sequence)));
  duringRead = undefined;
  assert.equal(reads,2);
  for(const response of results) assert.ok(response.hints.some(h=>h.topic==='dns-failover' && h.providerId==='A'));
  assert.ok(results[0].hints.some(h=>h.type==='command-ready'));
  const latest = channel.currentSequence();
  assert.equal((await poll('foreign',latest)).hints.length,0);
  assert.equal((await poll('two',latest)).hints.length,0);
  // Resposta anterior perdida: o lembrete volta enquanto a queda persiste.
  now += 21000;
  assert.ok((await poll('two',latest)).hints.some(h=>h.providerId==='A'));
  // Recuperação: o servidor para de repetir o aviso.
  rows = []; now += 21000;
  assert.equal((await poll('two',latest)).hints.length,0);
  assert.equal(channel.currentDeviceChannelStats().waitingPolls,0);
});
