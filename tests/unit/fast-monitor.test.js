import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as settle} from 'node:timers/promises';
import {fastSchedule} from '../../src/modules/provider-monitor/fast-schedule.js';
import {createFastHttp} from '../../src/modules/provider-monitor/fast-http.js';

function fixture(){
  let time=1000,good=true;
  const calls=[],samples=[];
  const engine=fastSchedule(async key=>{
    calls.push(key);
    return {address:'192.0.2.1',good,latencyMs:2,sampledAt:new Date(time)};
  },(target,sample)=>samples.push([target.rows.length,sample.good]),{now:()=>time,random:()=>0});
  engine.configure([{id:'A',baseUrl:'https://a.test'},{id:'B',baseUrl:'https://a.test/'},
    {id:'C',baseUrl:'https://a.test/other'}]);
  return {engine,calls,samples,async advance(ms){time+=ms;engine.tick();await settle();},good(v){good=v;}};
}
test('duas redes compartilham o HTTP, dois caminhos têm HTTP próprio e um único ping',async()=>{
  const f=fixture();await f.advance(0);
  assert.equal(f.calls.length,2);assert.deepEqual(f.samples.map(s=>s[0]),[2,1]);
  assert.equal(f.engine.byAddress.size,1);
  for(let i=0;i<30;i++)f.engine.echo('192.0.2.1',40);
  f.engine.echo('192.0.2.1',95);await settle();
  assert.equal(f.calls.length,4);assert.equal(f.engine.ping.get('192.0.2.1').mean,40);
  f.engine.echo('192.0.2.1',200);await settle();assert.equal(f.calls.length,4);
  f.engine.stop();
});
test('ICMP bloqueado não acusa queda; duas perdas após sucesso antecipam a verificação',async()=>{
  const f=fixture();await f.advance(0);
  for(let i=0;i<5;i++)f.engine.echo('192.0.2.1',null);
  await settle();assert.equal(f.calls.length,2);
  f.engine.echo('192.0.2.1',40);
  f.engine.echo('192.0.2.1',null);f.engine.echo('192.0.2.1',null);
  await settle();assert.equal(f.calls.length,4);assert.ok(f.samples.every(([,good])=>good));
});
test('ping normal, HTTP falha e recupera na confirmação; tentativa independente e sem duplicar sondagem padrão',async()=>{
  const f=fixture();await f.advance(0);f.good(false);
  f.engine.echo('192.0.2.1',12);await f.advance(4000);
  const target=f.engine.targets.get('https://a.test/');assert.equal(target.failures,1);
  const previous=f.calls.length;
  await f.engine.standard('https://a.test',0);assert.equal(f.calls.length,previous);
  await f.advance(999);assert.equal(f.calls.length,previous);
  f.good(true);await f.advance(1);assert.equal(target.failures,0);
  f.good(false);await f.advance(4000);await f.advance(1000);assert.equal(target.failures,2);
});
test('tempo limite inclui resolução DNS travada; nunca abre socket após vencimento',async()=>{
  let complete;
  const probe=createFastHttp((_host,_opts,cb)=>{complete=cb;},1200);
  const result=await probe('https://host.test',30);
  assert.equal(result.good,false);assert.match(result.error,/Timeout/);
  complete(null,[{address:'127.0.0.1',family:4}]);await settle();
});
