import { probeTargetKey } from './probe-dedup.js';

// Um estado por requisição HTTP efetiva. Os cadastros de cada rede permanecem separados.
export function fastSchedule(probe, onSample, {limit=384, now=Date.now, random=Math.random}={}) {
  const targets = new Map(), ping = new Map(), byAddress = new Map();
  let pending = 0, stopped = false;
  function bind(target, ip) {
    if (target.address === ip) return;
    const old = byAddress.get(target.address);
    old?.delete(target);
    if (old && !old.size) { byAddress.delete(target.address); ping.delete(target.address); }
    target.address = ip;
    if (ip) {
      if (!byAddress.has(ip)) byAddress.set(ip,new Set());
      byAddress.get(ip).add(target);
    }
  }
  function configure(providers) {
    const groups = new Map();
    for (const provider of providers) {
      const key = probeTargetKey(provider.baseUrl);
      if (!groups.has(key)) groups.set(key,[]);
      groups.get(key).push(provider);
    }
    for (const [key,t] of targets) if (!groups.has(key)) {bind(t,null); targets.delete(key);}
    for (const [key,rows] of groups) {
      let t = targets.get(key);
      if (!t) {
        t = {key,due:now()+Math.floor(random()*4000),failures:0};
        targets.set(key,t);
      }
      t.rows = rows;
    }
  }
  function start(t) {
    if (t.work) return t.work;
    const began = now();
    t.queueMs = Math.max(0,began-t.due);
    pending++;
    t.work = Promise.resolve().then(() => probe(t.key)).then(sample => {
      if (stopped || targets.get(t.key)!==t) return sample;
      // Sem o endereço ainda: tenta de novo em 1 s, sem contar como falha nem como resposta.
      if (sample.pending) { t.due = now()+1000; return sample; }
      bind(t,sample.address);
      t.last = sample;
      t.failures = sample.good ? 0 : Math.min(2,t.failures+1);
      t.due = t.failures===1 ? now()+1000 : began+4000;
      onSample(t,sample);
      return sample;
    }).finally(() => { pending--; t.work = null; });
    return t.work;
  }
  function tick() {
    if (stopped || pending>=limit) return;
    const due = [...targets.values()].filter(t=>!t.work && t.due<=now())
      .sort((a,b)=>(b.failures===1)-(a.failures===1) || a.due-b.due);
    for (const t of due) {
      if (pending>=limit) break;
      void start(t).catch(e=>console.warn('[provider-monitor] HTTP',e.message));
    }
  }
  function echo(ip,ms) {
    if (!byAddress.has(ip)) return;
    const p = ping.get(ip) || {history:[],misses:0};
    const mean = p.history.length ? p.history.reduce((a,b)=>a+b,0)/p.history.length : null;
    p.ms=ms; p.at=now(); p.mean=mean;
    p.misses=ms===null ? p.misses+1 : 0;
    const spike = ms!==null && mean!==null && ms>2*mean && ms-mean>=50;
    if (ms!==null) {p.history.push(ms); if(p.history.length>30)p.history.shift();}
    if ((spike || (p.history.length && p.misses===2)) && (!p.trigger || now()-p.trigger>=4000)) {
      p.trigger=now();
      for (const t of byAddress.get(ip)) if (!t.work && !t.failures) t.due=Math.min(t.due,now());
      tick();
    }
    ping.set(ip,p);
  }
  function standard(key, ttlMs) {
    const t=targets.get(probeTargetKey(key));
    if(!t)return null;
    if(t.work)return t.work;
    if(t.last && (now()-t.last.sampledAt.getTime()<ttlMs || t.failures===1 || pending>=limit))return t.last;
    if(pending>=limit)return null;
    return start(t);
  }
  return {configure,tick,echo,standard,targets,ping,byAddress,stop(){stopped=true;targets.clear();byAddress.clear();ping.clear();}};
}
