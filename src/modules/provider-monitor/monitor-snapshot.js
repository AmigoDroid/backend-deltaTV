import { z } from 'zod';
import { PartnerProvider } from '../../db/models/index.js';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { env } from '../../config/env.js';

export const metricIds = z.string().max(1850).transform(s=>s.split(",")).pipe(z.array(z.string().uuid()).min(1).max(50));
const key = createHash('sha256').update(env.databaseUrl).digest('hex').slice(0,20);
const uid = process.getuid?.();
const dir = join(tmpdir(), 'deltatv-monitor-'+(uid ?? 'local')+'-'+key);
const path = join(dir,'metrics.json');
let cached, readAt=0, pending;
export async function writeMetrics(rows) {
  await fs.mkdir(dir,{mode:0o700,recursive:true});
  const st=await fs.lstat(dir);
  if (!st.isDirectory() || (uid!=null && (st.uid!==uid || (st.mode & 0o077)))) throw Error('Diretório de métricas inválido');
  const temp=join(dir,randomUUID());
  try {
    await fs.writeFile(temp,JSON.stringify({at:Date.now(),rows}),{mode:0o600,flag:'wx'});
    await fs.rename(temp,path);
  } finally { await fs.rm(temp,{force:true}); }
}
export async function hasRecentMetrics() {
  if (Date.now()-readAt>900 && !pending) {
    pending=fs.readFile(path,'utf8').then(raw=>{cached=JSON.parse(raw);})
      .catch(()=>{cached=null;}).finally(()=>{readAt=Date.now();pending=null;});
  }
  if(pending) await pending;
  return Boolean(cached && Date.now()-cached.at<=8000);
}
export async function readMetrics(ids, partnerId) {
  const metrics={};
  if(!await hasRecentMetrics()) return metrics;
  for(const id of ids){
    const row=cached.rows[id];
    if(row && (!partnerId || row.partnerId===partnerId)) {
      const {partnerId:owner,...values}=row;
      metrics[id]=values;
    }
  }
  if (partnerId && Object.keys(metrics).length) {
    const authorized = await PartnerProvider.findAll({where:{id:Object.keys(metrics),partnerId,status:'active',deletedAt:null},
      attributes:['id'],raw:true});
    return Object.fromEntries(authorized.map(row=>[row.id,metrics[row.id]]));
  }
  return metrics;
}
