import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {lookup} from 'node:dns';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {fastSchedule} from '../../src/modules/provider-monitor/fast-schedule.js';
import {createFastHttp} from '../../src/modules/provider-monitor/fast-http.js';
import {healthTransition} from '../../src/modules/provider-monitor/health-policy.js';
import {smoothLatency} from '../../src/modules/provider-monitor/probe-policy.js';
import {EventEmitter} from 'node:events';

const moduleUrl=new URL('../../src/modules/provider-monitor/fast-monitor.js',import.meta.url);
for(const count of (process.env.DELTA_MONITOR_BENCH==='1'?[100,300,500]:[8])){
  test('HTTP local, queda simultânea e recuperação de '+count+' URLs', {timeout:45000,skip:typeof vm.SourceTextModule!=="function"},async()=>{
    let offline=false, cut, active=0, peak=0, ops=0, writes=0;
    const faults=new Map(), recoveries=new Set(), warm=new Set(), sockets=new Set();
    const server=createServer((req,res)=>{
      active++;ops++;peak=Math.max(peak,active);
      res.once('close',()=>active--);
      if(!offline || req.url==='/control')res.writeHead(200).end();
    });
    server.on('connection',s=>{sockets.add(s);s.once('close',()=>sockets.delete(s));});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const port=server.address().port;
    const providers=Array.from({length:count},(_,i)=>({id:String(i),partnerId:'p',
      baseUrl:'http://localhost:'+port+'/'+i,state:'healthy',successes:2}));
    providers.push({...providers[0],id:'control',baseUrl:'http://localhost:'+port+'/control'});
    providers.push({...providers[0],id:'shared',partnerId:'second-partner'});
    let owner, elections=0, inventoryReads=0;
    class PgSession extends EventEmitter {
      async connect(){}
      async end(){if(owner===this) owner=null;}
      async query(sql,params){
        if(sql.includes('pg_try_advisory_lock')){
          if(!owner){owner=this;elections++;}
          return {rows:[{elected:owner===this}]};
        }
        if(sql.includes('LEFT JOIN provider_health')){inventoryReads++;return {rows:providers};}
        if(sql.startsWith('INSERT')){
          assert.equal(owner,this);
          writes++;return {rows:JSON.parse(params[0]).map(row=>({provider_id:row.id}))};
        }
        return {rows:[]};
      }
    }
    const deps={
      pg:{default:{Client:PgSession}},
      './fast-schedule.js':{fastSchedule},'./fast-http.js':{createFastHttp},
      './health-policy.js':{healthTransition},'./probe-policy.js':{smoothLatency},
      '../../config/env.js':{env:{}},'../../shared/ssrf.js':{safeLookup:(host,opts,cb)=>lookup(host,{all:true,family:4},cb)},
      './monitor-snapshot.js':{writeMetrics:async rows=>{
        for(const [id,r] of Object.entries(rows))if(r.httpStatus===200)warm.add(id);
      }}
    };
    const ctx=vm.createContext({console,Date,URL,process,setInterval,clearInterval,setTimeout,clearTimeout});
    const mod=new vm.SourceTextModule(await readFile(moduleUrl,'utf8'),{context:ctx,identifier:moduleUrl.href,
      initializeImportMeta(meta){meta.url=moduleUrl.href;}});
    await mod.link(async name=>{
      const vals=deps[name]||await import(name);
      return new vm.SyntheticModule(Object.keys(vals),function(){
        for(const [key,value] of Object.entries(vals))this.setExport(key,value);
      },{context:ctx});
    });
    await mod.evaluate();
    let monitor,standby;
    async function until(fn,limit=12000){
      const end=Date.now()+limit;
      while(!fn()){assert.ok(Date.now()<end,'prazo do teste excedido');await sleep(25);}
    }
    try{
      const options={slowMs:1200,standardMs:15000,startStandardMs:10000,electMs:2000,
        onStandard:()=>monitor.sample(providers[0].baseUrl,5000),onChanges:async rows=>{
          for(const r of rows){
            if(r.state==='down')faults.set(r.id,Date.now()-cut);
            if(!offline && faults.has(r.id) && r.state==='healthy')recoveries.add(r.id);
          }
        }};
      monitor=mod.namespace.startFastMonitor(options);
      standby=mod.namespace.startFastMonitor(options);
      await until(()=>warm.size===providers.length);
      const cpu=process.cpuUsage();cut=Date.now();offline=true;
      await until(()=>faults.size===count+1);
      assert.ok(!faults.has('control'));
      const times=[...faults.values()].sort((a,b)=>a-b);
      console.log(JSON.stringify({urls:count,peakConnections:peak,maxMs:times.at(-1),
        p99Ms:times[Math.ceil(times.length*.99)-1],cpuMs:Math.round((process.cpuUsage(cpu).user+process.cpuUsage(cpu).system)/1000),
        rssMiB:Math.round(process.memoryUsage().rss/1048576),httpRequests:ops,batchWrites:writes}));
      assert.ok(times.at(-1)<=10000,'queda até callback de aviso > 10s');
      offline=false;
      await until(()=>recoveries.size===count+1,16000);
      assert.equal(elections,1);
      const before=inventoryReads;
      monitor.stop();monitor=null;
      await until(()=>elections===2 && inventoryReads>before,3500);
    }finally{
      monitor?.stop();standby?.stop();for(const socket of sockets)socket.destroy();
      await new Promise(resolve=>server.close(resolve));
    }
  });
}
