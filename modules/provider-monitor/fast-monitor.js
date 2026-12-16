import pg from 'pg';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { env } from '../../config/env.js';
import { safeLookup } from '../../shared/ssrf.js';
import { healthTransition } from './health-policy.js';
import { smoothLatency } from './probe-policy.js';
import { fastSchedule } from './fast-schedule.js';
import { createFastHttp } from './fast-http.js';
import { writeMetrics } from './monitor-snapshot.js';

const inventory = `SELECT p.id,p.partner_id AS "partnerId",p.base_url AS "baseUrl",
  h.state,h.failures,h.successes,h.latency_ms AS "latencyMs",h.last_good_at AS "lastGoodAt"
  FROM partner_providers p LEFT JOIN provider_health h ON h.provider_id=p.id
  WHERE p.status='active' AND p.deleted_at IS NULL`;
const save = `INSERT INTO provider_health(provider_id,state,latency_ms,last_checked_at,last_good_at,
  failures,successes,last_error)
  SELECT x.id,x.state,x.latency,x.checked,x.good,x.failures,x.successes,x.error
  FROM jsonb_to_recordset($1::jsonb) AS x(id uuid,"partnerId" uuid,url text,state text,latency int,checked timestamptz,
  good timestamptz,failures int,successes int,error text)
  JOIN partner_providers p ON p.id=x.id AND p.partner_id=x."partnerId" AND p.base_url=x.url AND p.deleted_at IS NULL AND p.status='active'
  ON CONFLICT(provider_id) DO UPDATE SET state=excluded.state,latency_ms=excluded.latency_ms,
  last_checked_at=excluded.last_checked_at,last_good_at=excluded.last_good_at,failures=excluded.failures,
  successes=excluded.successes,last_error=excluded.last_error,updated_at=now()
  WHERE provider_health.last_checked_at IS NULL OR provider_health.last_checked_at<excluded.last_checked_at
  RETURNING provider_id`;

// Uma única consulta por vez na sessão dedicada. O query_timeout do node-pg começa a contar já na fila,
// então enfileirar direto no Client fazia consultas rápidas "vencerem" atrás de uma lenta.
function serialSession(conn){
  let tail=Promise.resolve(), waiting=0, okAt=0;
  return {
    query(sql,params){
      waiting++;
      const run=tail.then(()=>conn.query(sql,params)).then(r=>{okAt=Date.now();return r;});
      tail=run.catch(()=>{}).finally(()=>{waiting--;});
      return run;
    },
    needsHeartbeat:()=>waiting===0 && Date.now()-okAt>=15000,
  };
}

function runLeader(db, {slowMs,onChanges,onStandard,startStandardMs,standardMs}) {
  let lastFlush=0;
  let alive=true, flushing=false, listing=false, writing=false, child, lastSpawn=0, sent='', blocked=false;
  const providers=new Map(), lastSaved=new Map(), dirty=new Map();
  const engine=fastSchedule(createFastHttp(safeLookup,slowMs),(target,sample)=>{
    for(const row of target.rows){
      const p=providers.get(row.id);
      if(!p || p.baseUrl!==row.baseUrl) continue;
      const next=healthTransition(p,sample);
      const latency=sample.good?smoothLatency(p.latencyMs,sample.latencyMs):sample.latencyMs;
      Object.assign(p,next,{latencyMs:latency});
      if(sample.good)p.lastGoodAt=sample.sampledAt;
      const saved=lastSaved.get(p.id);
      if(!saved || saved.state!==p.state || Date.now()-saved.at>45000 || dirty.has(p.id)){
        dirty.set(p.id,{id:p.id,partnerId:p.partnerId,url:p.baseUrl,state:p.state,latency,checked:sample.sampledAt,
          good:p.lastGoodAt,failures:p.failures,successes:p.successes,error:sample.error});
      }
    }
  });
  async function load(){
    if(listing || !alive)return;
    listing=true;
    try{
      const {rows}=await db.query(inventory);
      if(!alive)return;
      const ids=new Set(rows.map(p=>p.id));
      for(const id of providers.keys())if(!ids.has(id)){providers.delete(id);lastSaved.delete(id);dirty.delete(id);}
      for(const row of rows){
        const existing = providers.get(row.id);
        if(existing?.baseUrl===row.baseUrl && existing.partnerId===row.partnerId)continue;
        const p={...row,failures:row.state==='down'?2:0,successes:0};
        providers.set(p.id,p);dirty.delete(p.id);
        lastSaved.set(p.id,{state:p.state,at:0});
      }
      engine.configure([...providers.values()]);
    }finally{listing=false;}
  }
  async function flush(){
    if(flushing || !dirty.size || !alive)return;
    // Mudança de estado (queda/recuperação) grava na hora; o resto é agrupado a cada 10 s.
    const urgent=[...dirty.values()].some(row=>lastSaved.get(row.id)?.state!==row.state);
    if(!urgent && Date.now()-lastFlush<10000)return;
    lastFlush=Date.now();
    flushing=true;
    const batch=[...dirty.values()];
    try {
      const result=await db.query(save,[JSON.stringify(batch)]);
      if(!alive)return;
      const written=new Set(result.rows.map(r=>r.provider_id)),changes=[];
      for(const row of batch){
        if(dirty.get(row.id)===row)dirty.delete(row.id);
        if(!written.has(row.id))continue;
        if(lastSaved.get(row.id)?.state!==row.state)changes.push(row);
        lastSaved.set(row.id,{state:row.state,at:row.checked.getTime()});
      }
      if(changes.length)await onChanges(changes);
    }finally{flushing=false;}
  }
  function ping(){
    if(!alive)return;
    if(!child){
      if(Date.now()-lastSpawn<60000)return;
      lastSpawn=Date.now();
      const worker=spawn('python3',['-u',fileURLToPath(new URL('./icmp-worker.py',import.meta.url))],
        {stdio:['pipe','pipe','inherit']});
      child=worker;sent='';blocked=false;
      worker.on('error',e=>console.warn('[provider-monitor] ICMP:',e.message));
      worker.stdin.on('error',()=>{});
      worker.stdin.on('drain',()=>{if(child===worker)blocked=false;});
      worker.on('close',()=>{if(child===worker)child=null;});
      createInterface({input:worker.stdout}).on('line',line=>{
        if(!alive)return;
        try{for(const [ip,ms] of JSON.parse(line))engine.echo(ip,ms);}catch(e){console.warn('[provider-monitor] ICMP:',e.message);}
      });
    }
    if(blocked || !child.stdin.writable)return;
    const list=JSON.stringify([...engine.byAddress.keys()].sort());
    if(sent!==list){sent=list;blocked=!child.stdin.write(list+'\n');}
  }
  async function snapshot(){
    if(writing || !alive)return;
    writing=true;
    try{
      const rows={};
      for(const t of engine.targets.values()){
        const r=t.last, p=engine.ping.get(t.address);
        for(const row of t.rows)rows[row.id]={partnerId:row.partnerId,
          httpMs:r?.latencyMs??null,httpStatus:r?.status??null,httpError:r?.error??null,httpAt:r?.sampledAt??null,
          pingMs:p && Date.now()-p.at<3500?p.ms:null,pingAt:p && Date.now()-p.at<3500?p.at:null,meanPingMs:p?.mean??null,queueMs:t.queueMs??null};
      }
      await writeMetrics(rows);
    }finally{writing=false;}
  }
  const safe=fn=>()=>Promise.resolve().then(()=>alive && fn()).catch(e=>console.warn('[provider-monitor]',e.message));
  const timers=[[engine.tick,25],[flush,1000],[load,60000],[ping,500],[snapshot,2000],[onStandard,standardMs]]
    .map(([fn,ms])=>setInterval(safe(fn),ms).unref());
  timers.push(setTimeout(safe(onStandard),startStandardMs).unref());
  safe(load)();
  return {
    sample:(raw,ttlMs)=>engine.standard(raw,ttlMs),
    stop(){alive=false;for(const timer of timers)clearTimeout(timer);engine.stop();child?.kill();}
  };
}

// O lock pertence à sessão dedicada. Uma segunda instância assume após sua perda.
export function startFastMonitor(options){
  let client,session,leader,checking=false,stopped=false,failures=0,retryAt=0;
  async function elect(){
    if(stopped || checking || Date.now()<retryAt)return;
    checking=true;
    try{
      if(!client){
        const conn=new pg.Client({connectionString:env.databaseUrl,ssl:env.dbSsl?{rejectUnauthorized:env.dbSslStrict}:false,
          application_name:'deltatv-fast-monitor',connectionTimeoutMillis:5000,statement_timeout:5000,query_timeout:10000,keepAlive:true});
        client=conn;session=serialSession(conn);
        const lost=()=>{if(client===conn){leader?.stop();leader=null;client=null;void conn.end().catch(()=>{});}};
        conn.on('error',lost);conn.on('end',lost);
        await conn.connect();
      }
      const conn=client;
      if(!conn || stopped)return;
      if(leader){if(session.needsHeartbeat())await session.query('SELECT 1');failures=0;return;}
      const {rows}=await session.query('SELECT pg_try_advisory_lock(1381258308, 2041) AS elected');
      if(!stopped && conn===client && rows[0].elected)leader=runLeader(session,options);
      failures=0;
    }catch(e){
      // Banco sobrecarregado: esperar 2, 4, 8... até 60 s em vez de reconectar e recarregar tudo sem parar.
      const delay=Math.min(60000,2000*2**Math.min(5,failures++));
      retryAt=Date.now()+delay;
      console.warn('[provider-monitor] eleição:',e.message,`(nova tentativa em ${delay/1000}s)`);
      leader?.stop();leader=null;
      const old=client;client=null;if(old)void old.end().catch(()=>{});
    }finally{checking=false;}
  }
  void elect();const timer=setInterval(elect,options.electMs??5000).unref();
  return {sample:(raw,ttlMs)=>leader?.sample(raw,ttlMs),stop(){
    stopped=true;clearInterval(timer);leader?.stop();leader=null;const old=client;client=null;if(old)void old.end().catch(()=>{});
  }};
}
