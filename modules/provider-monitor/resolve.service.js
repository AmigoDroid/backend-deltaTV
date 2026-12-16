import { rememberSelectedProvider } from "./active-route.service.js";
import { webActivationDefaults } from "../settings/platform-settings.service.js";
import { webProvider } from "../web/web-https.js";
import { xtreamApiUrl } from "./url-utils.js";
import { freshnessWindowSeconds } from "./visibility.service.js";
import { createHash } from "node:crypto";
import { PartnerCode, ProviderHealth } from "../../db/models/index.js";
import { sequelize } from "../../db/sequelize.js";
import { QueryTypes } from "sequelize";
import { safeGet } from "../../shared/ssrf.js";
import { serversForCode } from "./code-pool.service.js";
import {getServicePlan} from "../service-plans/plan.service.js";

// A seleção ocorre na abertura/atualização do catálogo, NUNCA em cada segmento de vídeo.
// A troca só entrega uma reserva autorizada após validar a conta desta ativação.
const enabled = () => process.env.PROVIDER_MONITOR_ENABLED === "true" && process.env.PROVIDER_SMART_RESOLVER !== "false";
let cacheGeneration = 0;
const HEALTH_MS = 20_000, VERIFY_OK_MS = 600_000, VERIFY_BAD_MS = 30_000;
const MAX_CHECKS = 3500, MAX_HEALTH = 1000, MAX_SIMULTANEOUS = 6;
const validations = new Map(), healthCache = new Map();
const inFlight = new Map();
let verifying = 0;
const put = (m,k,v,limit) => {m.delete(k);m.set(k,v);if(m.size>limit)m.delete(m.keys().next().value);};
const keyOf = (p,username,password) => createHash("sha256").update(`${p.id}\0${p.baseUrl}\0${username}\0${password}`).digest("hex");
export function clearResolutionCache() { cacheGeneration++; validations.clear(); healthCache.clear();}

async function statesOf(servers) {
  const ids = servers.map(s=>s.id);
  const key=ids.slice().sort().join(",");
  const hit=healthCache.get(key);
  if(hit && Date.now()-hit.at<HEALTH_MS)return hit.states;
  const generation = cacheGeneration;
  const rows=await ProviderHealth.findAll({where:{providerId:ids},attributes:["providerId","state","latencyMs","lastCheckedAt"],raw:true});
  const states=new Map(rows.map(r=>[r.providerId,r]));
  if (generation !== cacheGeneration) return statesOf(servers);
  put(healthCache,key,{at:Date.now(),states},MAX_HEALTH);
  return states;
}

async function verifyAlternative(server, username, password, fresh = false) {
  const key=keyOf(server,username,password), now=Date.now();
  const old=validations.get(key);
  if(old && (!fresh || !old.ok) && now-old.at < (old.ok?VERIFY_OK_MS:VERIFY_BAD_MS))return old.ok;
  if(inFlight.has(key))return inFlight.get(key);
  if(verifying>=MAX_SIMULTANEOUS)return false;
  verifying++;
  const generation = cacheGeneration;
  const pending=(async()=>{
    let res, ok = false;
    try {
      const api = xtreamApiUrl(new URL(server.baseUrl).origin);
      api.searchParams.set("username", username);
      api.searchParams.set("password", password);
      const url = api.toString();
      // Não seguir redirects: credenciais não devem ser encaminhadas para outro domínio.
      res=await safeGet(url,{maxRedirects:0,timeoutMs:1800,signal:AbortSignal.timeout(1800),headers:{"user-agent":"DeltaTV-Resolver/1.0",accept:"application/json"}});
      if(res.statusCode!==200)return false;
      let size=0, chunks=[];
      for await(const chunk of res){size+=chunk.length;if(size>32*1024)return false;chunks.push(chunk);}
      const ui=JSON.parse(Buffer.concat(chunks).toString("utf8"))?.user_info;
      ok=Number(ui?.auth)===1 && String(ui?.status??"Active").toLowerCase()==="active";
      return ok && generation === cacheGeneration;
    }catch{return false;}
    finally{
      res?.destroy();
      if (generation === cacheGeneration) put(validations,key,{at:Date.now(),ok},MAX_CHECKS);
    }
  })().finally(()=>{verifying--;inFlight.delete(key);});
  inFlight.set(key,pending);
  return pending;
}

/**
 * Núcleo da escolha de DNS, compartilhado pela ativação legada e pela instalação white-label.
 * O "sujeito" fornece SOMENTE o que muda entre os dois: de onde vêm as preferências (rota atual, override,
 * emergência, falha relatada), onde gravar a rota escolhida e como adaptar o servidor (proxy HTTPS do web).
 * A precedência é a mesma para os dois: override > emergência do código > automático por saúde/latência.
 */
async function selectProvider({code, original, credentials, loadPreferences, remember, adapt}) {
    const plan=await getServicePlan(code.partnerId);
    if(!plan.features.autoFailover){
      // Prioridades manuais funcionam para planos sem failover, sem habilitar
      // a seleção automática de servidores como benefício permanente.
      const preferences=await loadPreferences(false);
      if(!preferences?.deviceProviderId && !preferences?.codeProviderId){
        // Sem prioridade vigente, preservar a pool original do código.
        const current=(await serversForCode(code,{bypassCache:true,emergency:true})).map(adapt);
        if(current.some(s=>s.id===original?.id))return {provider:original,verified:false};
        const next=current.find(s=>s.status==='active');
        if(next && await verifyAlternative(next,credentials.username,credentials.password)){
          await remember(next.id).catch(()=>{});
          return {provider:next,verified:true};
        }
        return {provider:original,verified:false};
      }
      const permitted=(await serversForCode(code,{bypassCache:true,emergency:true,extraProviderId:preferences.codeProviderId})).map(adapt);
      const health=await statesOf(permitted);
      for(const providerId of [preferences.deviceProviderId,preferences.codeProviderId]){
        const forced=permitted.find(s=>s.id===providerId && s.status==='active');
        if(!forced || forced.id===preferences.avoidProviderId || health.get(forced.id)?.state==='down')continue;
        // Amostra de outros códigos não comprova autenticação DESTA TV.
        if(forced.id!==original?.id &&
           !(await verifyAlternative(forced,credentials.username,credentials.password)))continue;
        await remember(forced.id).catch(()=>{});
        return {provider:forced,verified:forced.id!==original?.id};
      }
      return {provider:original,verified:false};
    }
    // Consulta as prioridades uma única vez, incluindo falha relatada pela TV.
    const preferences = await loadPreferences(true);
    const avoidId=preferences?.avoidProviderId || null;
    // A emergência pode utilizar uma DNS fora da pool quando o limite já está cheio,
    // SEM excluir permanentemente as associações anteriores do código.
    const servers=(await serversForCode(code,{extraProviderId:preferences?.codeProviderId})).map(adapt);
    if(!servers.length)return {provider:null,verified:false};
    const states=await statesOf(servers);
    const originalHealth=states.get(original?.id);
    const previousId = preferences?.lastProviderId || original?.id;
    const recovering = Boolean(avoidId) || originalHealth?.state === "down" || states.get(previousId)?.state === "down";
    const canReuseOriginal = !recovering && original?.id === previousId;
    const fallback={provider:canReuseOriginal && servers.some(s=>s.id===original?.id) && originalHealth?.state!=="down"?original:null,verified:false};
    // Precedência: override da ativação > emergência por código > seleção automática.
    // Não sobrepor erro relatado pelo aparelho ou DNS confirmada como down.
    const deviceForced=servers.find(s=>s.id===preferences?.deviceProviderId && s.status==='active');
    if(deviceForced && deviceForced.id!==avoidId && states.get(deviceForced.id)?.state!=='down' &&
      (canReuseOriginal && deviceForced.id===original?.id || await verifyAlternative(deviceForced,credentials.username,credentials.password,deviceForced.id!==previousId))) {
      await remember(deviceForced.id).catch(()=>{});
      return {provider:deviceForced,verified:!canReuseOriginal || deviceForced.id!==original?.id};
    }
    const forced=servers.find(s=>s.id===preferences?.codeProviderId && s.status==='active');
    if(forced && forced.id!==avoidId && states.get(forced.id)?.state!=='down' &&
      (canReuseOriginal && forced.id===original?.id || await verifyAlternative(forced,credentials.username,credentials.password,forced.id!==previousId))) {
      await remember(forced.id).catch(()=>{});
      return {provider:forced,verified:!canReuseOriginal || forced.id!==original?.id};
    }
    const now=Date.now();
    const freshMs = (await freshnessWindowSeconds()) * 1000;
    const ranked=servers.filter(s=>s.id!==avoidId && s.status==="active" && ["healthy", "slow"].includes(states.get(s.id)?.state)
      && now-new Date(states.get(s.id).lastCheckedAt).getTime()<freshMs)
      .sort((a,b)=>(states.get(a.id).state === "slow")-(states.get(b.id).state === "slow")
        || (states.get(a.id).latencyMs??99999)-(states.get(b.id).latencyMs??99999)
        || a.priority-b.priority);
    if (recovering) {
      // Reserva sem medição recente só entra após autenticação nesta chamada.
      const rankedIds = new Set(ranked.map(server => server.id));
      ranked.push(...servers.filter(server => server.status === "active" && server.id !== avoidId &&
        states.get(server.id)?.state !== "down" && !rankedIds.has(server.id)));
    }
    if(!ranked.length)return fallback;
    // Cada GET /client/xtream prioriza a menor latência saudável medida.
    // O cache de 60s do Roku evita requisições repetitivas; o "pin" de 120s
    // não pode sobrepor uma rota comprovadamente mais rápida na reconexão.
    const selected = ranked[0];
    if(canReuseOriginal && selected.id===original?.id){
      await remember(selected.id).catch(e=>console.warn("[smart-resolver] estado atual",e.message));
      return {provider:selected,verified:false};}
    // Tenta progressivamente alternativas saudáveis dentro do orçamento de latência.
    // Cada validação possui timeout individual; não bloquear o catálogo indefinidamente.
    const deadline = Date.now() + 5500;
    for (const candidate of ranked) {
      if (Date.now() >= deadline) break;
      if (await verifyAlternative(candidate, credentials.username, credentials.password, candidate.id !== previousId)) {
        await remember(candidate.id).catch(e=>console.warn("[smart-resolver] estado atual",e.message));
        return { provider: candidate, verified: true };
      }
    }
    return fallback;
}

/** Escolhe um servidor seguro para as credenciais de UMA ativação, sem mudar seu vínculo no banco. */
export async function resolveForActivation(activation, original, credentials) {
  activation = await webActivationDefaults(activation);
  original = webProvider(original, activation);
  if (!enabled() || !activation.partnerCodeId || !activation.partnerId || activation.playlistUrlEnc) return {provider:original, verified:false};
  try {
    const code=await PartnerCode.findByPk(activation.partnerCodeId,{attributes:["id","partnerId","providerId","status","expiresAt"]});
    if(!code || code.partnerId!==activation.partnerId || code.status!=="active" || (code.expiresAt && code.expiresAt<=new Date()))return {provider:original,verified:false};
    const loadPreferences = async (withRoute) => {
      if (!withRoute) {
      const [row]=await sequelize.query(`SELECT
        (SELECT provider_id FROM device_dns_overrides WHERE activation_id=:aid AND expires_at>now()) AS "deviceProviderId",
        (SELECT provider_id FROM code_dns_emergencies WHERE code_id=:codeId AND expires_at>now()) AS "codeProviderId",
        (SELECT avoid_provider_id FROM device_failover_requests WHERE activation_id=:aid AND expires_at>now()) AS "avoidProviderId"`,
        {replacements:{aid:activation.id,codeId:code.id},type:QueryTypes.SELECT});
      return row;
      }
      const [row] = await sequelize.query(`SELECT
      (SELECT provider_id FROM device_provider_routes WHERE activation_id=:aid) AS "lastProviderId",
      (SELECT provider_id FROM device_dns_overrides WHERE activation_id=:aid AND expires_at>now()) AS "deviceProviderId",
      (SELECT provider_id FROM code_dns_emergencies WHERE code_id=:codeId AND expires_at>now()) AS "codeProviderId",
      (SELECT avoid_provider_id FROM device_failover_requests WHERE activation_id=:aid AND expires_at>now()) AS "avoidProviderId"`,
      {replacements:{aid:activation.id,codeId:code.id},type:QueryTypes.SELECT});
      return row;
    };
    const remember = providerId => rememberSelectedProvider(activation.id, providerId);
    const adapt = server => webProvider(server, activation);
    return await selectProvider({code, original, credentials, loadPreferences, remember, adapt});
  } catch(e) {
    console.warn("[smart-resolver] erro de resolução",e.message);
    throw e;
  }
}

/** Rota atual de uma instalação white-label (uma linha, sem URL nem credencial). */
export async function whiteLabelRouteOf(wlActivationId) {
  if (!wlActivationId) return null;
  const [row] = await sequelize.query(`SELECT provider_id AS "providerId" FROM white_label_provider_routes
    WHERE wl_activation_id=:wid LIMIT 1`, {replacements:{wid:wlActivationId},type:QueryTypes.SELECT});
  return row?.providerId ?? null;
}
export async function rememberWhiteLabelRoute(wlActivationId, providerId) {
  if (!wlActivationId || !providerId) return;
  await sequelize.query(`INSERT INTO white_label_provider_routes (wl_activation_id,provider_id,updated_at)
    VALUES (:wid,:providerId,now())
    ON CONFLICT (wl_activation_id) DO UPDATE SET provider_id=EXCLUDED.provider_id,updated_at=EXCLUDED.updated_at
    WHERE white_label_provider_routes.provider_id IS DISTINCT FROM EXCLUDED.provider_id`,
  {replacements:{wid:wlActivationId,providerId}});
}

/**
 * Mesma seleção do legado para um app white-label vinculado a um código do parceiro.
 * subject = { code (já validado: ativo, não expirado, mesmo parceiro do app), wlActivationId (pode ser null no 1º login),
 *             originalProviderId (rota atual), avoidProviderId (DNS que o próprio app relatou com falha, só nesta chamada) }.
 * Override por TV individual NÃO se aplica ao white-label (v1). Emergência por código e regras do plano se aplicam.
 * Credenciais ficam só em memória (verifyAlternative); nunca são gravadas nem registradas.
 * Retorna {provider, verified, smart}: smart=false quando o resolvedor inteligente está desligado (o chamador valida em ordem).
 */
export async function resolveForWhiteLabel({code, wlActivationId = null, originalProviderId = null, avoidProviderId = null}, credentials) {
  const servers = await serversForCode(code, {bypassCache:true, emergency:true});
  const original = servers.find(s => s.id === originalProviderId) || null;
  if (!enabled()) return {provider:null, verified:false, smart:false};
  const loadPreferences = async (withRoute) => {
    const [row] = await sequelize.query(`SELECT
      (SELECT provider_id FROM white_label_provider_routes WHERE wl_activation_id=:wid) AS "lastProviderId",
      (SELECT provider_id FROM code_dns_emergencies WHERE code_id=:codeId AND expires_at>now()) AS "codeProviderId"`,
      {replacements:{wid:wlActivationId,codeId:code.id},type:QueryTypes.SELECT});
    return {lastProviderId: withRoute ? row?.lastProviderId ?? null : undefined, deviceProviderId:null,
      codeProviderId: row?.codeProviderId ?? null, avoidProviderId: avoidProviderId || null};
  };
  // Sempre devolve Promise: o núcleo encadeia .catch(). Sem instalação ainda (1º login), o chamador grava depois.
  const remember = providerId => wlActivationId ? rememberWhiteLabelRoute(wlActivationId, providerId) : Promise.resolve();
  const result = await selectProvider({code, original, credentials, loadPreferences, remember, adapt: server => server});
  return {...result, smart:true};
}
