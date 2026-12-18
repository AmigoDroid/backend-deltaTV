import { metricIds, readMetrics } from "./monitor-snapshot.js";
import { emergencyRoutes } from "./emergency.routes.js";
import {partnerPortalSales} from "../partner-portal-sales/sales.routes.js";
import {contentPortalAccessGuard} from "../partner-portal-sales/sales.service.js";
import { networkResourceGuard } from "../distribution/network.resources.js";
import { queueRemoteCommand, remoteControlOverview } from '../../realtime/remote-control.service.js';
import { providerQuality, recentQualityAlerts } from './quality.service.js';
import { macWriteLimiter } from "../../middleware/security.js";
import { auditParams, auditRead } from '../connection-audit/routes.js';
import { Router } from "express";
import { broadcastChange } from "../../realtime/socket.js";
import partnerOperations from "./partner-operations.routes.js";
import { z } from "zod";
import { authenticate,requirePartnerRole,portalPermissionGate } from "../../middleware/authenticate.js";
import { Partner, PartnerCode, Activation, PartnerProvider, ProviderHealthEvent } from "../../db/models/index.js";
import { Op, fn, col } from "sequelize";
import { listCodeServerIds } from "./code-pool.service.js";
import { AppError } from "../../shared/errors.js";
import { validate, partialInput } from "../../shared/validate.js";
import { actorOf } from "../../shared/audit.js";
import { listProviders,createProvider,updateProvider } from "../providers/provider.service.js";
import {codeDeletionPreview,deleteCodeOperational,providerDeletionPreview,deleteProviderOperational} from "../providers/operational-deletion.service.js";
import * as partners from "../partners/partner.service.js";
import { overview } from "./monitor.service.js";
import * as commerce from "../content-commerce/commerce.service.js";
import * as devices from "../devices/device.service.js";
import * as tvLists from "../devices/device-lists-manage.service.js";
import { configurationSchema } from "../devices/device-config.schema.js";
import { getServicePlan } from "../service-plans/plan.service.js";
import { setCodeServers, invalidateServerPools } from "./code-pool.service.js";
const r=Router();
r.use(authenticate,requirePartnerRole,portalPermissionGate);
r.use(async(req,_res,next)=>{
 const p=await Partner.findByPk(req.user.partnerId);
 if(!p||!["content","both"].includes(p.kind))throw new AppError(403,"FORBIDDEN","Portal exclusivo de parceiros de conteúdo.");
 if(p.status==='suspended'&&p.statusReason==='PENDING_PORTAL_MASTER_PAYMENT'){
  const allowed=req.method==='GET'&&['/portal-sales/my-package','/portal-sales/permissions','/portal-sales/eligibility'].includes(req.path)
   ||req.method==='POST'&&req.path==='/portal-sales/my-package/checkout';
  if(!allowed)throw new AppError(402,'PORTAL_MASTER_PAYMENT_PENDING','Confirme o pagamento do Pacote de Serviço antes de utilizar o painel.');
 }
 next();
});
// Scope realtime invalidations to THIS content partnership; never broadcast to unrelated revendas.
r.use(async(req,_res,next)=>{
  // Permite ao assinante vencido visualizar contrato/faturas e consultar distribuidor, sem liberar gestão operacional.
  if(!(req.method==='POST'&&req.path==='/portal-sales/my-package/checkout') &&
   (req.method!=="GET" || !/^\/(?:account|billing|portal-sales)(?:\/|$)/.test(req.path)))
   await contentPortalAccessGuard(req.user.partnerId);
  next();
});
r.use(networkResourceGuard);
r.use("/portal-sales",partnerPortalSales);
r.use("/emergency-dns",emergencyRoutes(req=>req.user.partnerId));
r.use((req,res,next)=>{
  if (["POST","PUT","PATCH","DELETE"].includes(req.method)) res.on("finish",()=>{
    if (res.statusCode >= 200 && res.statusCode < 300) {
      const topic = req.path.split("/").filter(Boolean)[0] || "data";
      broadcastChange({partnerId:req.user.partnerId,topic});
    }
  });
  next();
});
r.use("/", partnerOperations);
// Listas da TV a partir de um item de "Minhas TVs": só as listas da própria parceria; adiciona só com código dela.
r.get("/devices/:id/lists",validate({params:z.object({id:z.string().uuid()})}),async(req,res)=>
  res.set("Cache-Control","no-store").json(await tvLists.listsForActivation({activationId:req.valid.params.id,partnerId:req.user.partnerId})));
r.post("/devices/:id/remove-list",macWriteLimiter,validate({params:z.object({id:z.string().uuid()}),
  body:z.object({reason:z.string().trim().min(3).max(500).optional(),activationId:z.string().uuid().optional()}).strict()}),
  async(req,res)=>res.json(await tvLists.removeListForActivation({activationId:req.valid.params.id,partnerId:req.user.partnerId,
   targetActivationId:req.valid.body.activationId,reason:req.valid.body.reason,actor:actorOf(req)})));
r.post("/devices/:id/add-list",macWriteLimiter,validate({params:z.object({id:z.string().uuid()}),
  body:z.object({configuration:configurationSchema}).strict()}),
  async(req,res)=>res.json(await tvLists.addListForActivation({activationId:req.valid.params.id,partnerId:req.user.partnerId,
   input:req.valid.body.configuration,actor:actorOf(req)})));
r.get("/devices/:id/connection-audit", auditParams, auditRead(true));
r.get('/devices/:id/remote',validate({params:z.object({id:z.string().uuid()})}),async(req,res)=>
  res.set('Cache-Control','no-store').json(await remoteControlOverview(req.valid.params.id,req.user.partnerId)));
r.post('/devices/:id/remote',macWriteLimiter,validate({params:z.object({id:z.string().uuid()}),
  body:z.object({type:z.enum(['refresh-catalog','switch-list','sync-access','ping','diagnose','show-message','set-telemetry','failover','test-expiry-notice','clear-cache','reset-app']),
   targetActivationId:z.string().uuid().optional(),telemetryIntervalSeconds:z.number().int().min(45).max(180).optional(),note:z.string().trim().max(300).optional(),testDaysLeft:z.number().int().min(0).max(30).optional()}).strict()}),
  async(req,res)=>res.status(202).json(await queueRemoteCommand({activationId:req.valid.params.id,
   ...req.valid.body,actor:actorOf(req),partnerId:req.user.partnerId})));

r.get('/quality/servers',async(req,res)=>res.set('Cache-Control','no-store').json({
  servers:await providerQuality(req.user.partnerId),alerts:await recentQualityAlerts(req.user.partnerId),
  caveat:'Atribuição ao último servidor selecionado; redirects externos não são observados pelo gateway.'
}));
r.get("/overview",validate({query:z.object({metrics:metricIds.optional()})}),async(req,res)=>{
  res.set("Cache-Control","no-store");
  if(req.valid.query.metrics)return res.json(req.user.partnerId ? await readMetrics(req.valid.query.metrics,req.user.partnerId) : {});
  return res.json(await overview(req.user.partnerId));
});
r.get("/service-plan",async(req,res)=>res.set("Cache-Control","no-store").json(await getServicePlan(req.user.partnerId)));
r.get("/servers/:id/history",validate({params:z.object({id:z.string().uuid()})}),async(req,res)=>{
  const plan=await getServicePlan(req.user.partnerId);
  if(!plan.features.detailedHistory)throw new AppError(403,"PLAN_HISTORY_REQUIRED","Histórico detalhado disponível no Premium.");
  const provider=await PartnerProvider.findOne({where:{id:req.valid.params.id,partnerId:req.user.partnerId,deletedAt:null},attributes:["id"]});
  if(!provider)throw new AppError(404,"NOT_FOUND","Servidor não encontrado.");
  const events=await ProviderHealthEvent.findAll({where:{providerId:provider.id},order:[["occurredAt","DESC"]],limit:50,raw:true});
  res.set("Cache-Control","no-store").json({data:events});
});
r.get("/commercial",async(req,res)=>res.set("Cache-Control","no-store").json(await commerce.dashboard(req.user.partnerId)));
r.get("/devices",validate({query:z.object({codeId:z.string().uuid().optional(),q:z.string().max(40).optional(),page:z.coerce.number().int().min(1).default(1),pageSize:z.coerce.number().int().min(1).max(50).default(20)})}),
  async(req,res)=>res.set("Cache-Control","no-store").json(await commerce.listDevices(req.user.partnerId,req.valid.query)));
r.post("/devices/:id/revoke",validate({params:z.object({id:z.string().uuid()}),body:z.object({reason:z.string().trim().min(3).max(500)})}),
  async(req,res)=>{await devices.changeActivation(req.valid.params.id,"revoke",{scope:{partnerId:req.user.partnerId},actor:actorOf(req),reason:req.valid.body.reason});res.status(204).end();});
r.post("/codes/:id/credits",validate({params:z.object({id:z.string().uuid()}),body:z.object({quantity:z.number().int().min(-100000).max(100000).refine(n=>n!==0)})}),
  async(req,res)=>res.json(await commerce.allocate(req.user.partnerId,req.valid.params.id,req.valid.body,actorOf(req))));
const deleteRequest = z.object({
  confirmation: z.string().trim().min(1).max(160),
  reason: z.string().trim().max(400).optional(),
  replacementProviderId: z.string().uuid().nullable().optional(),
  force: z.boolean().optional(),
}).strict();
const srv=z.object({name:z.string().trim().min(2).max(120),baseUrl:z.string().url().max(500),priority:z.number().int().min(0).max(1000).default(0),status:z.enum(["active","disabled"]).default("active")});
// Busca e paginação no banco: milhares de códigos sem carregar tudo no navegador.
r.get("/codes",validate({query:z.object({q:z.string().trim().max(80).optional(),page:z.coerce.number().int().min(1).max(100000).default(1)})}),async(req,res)=>{
  const page=req.valid.query.page;
  const q=(req.valid.query.q||"").replace(/[\\%_]/g,"\\$&");
  const where={partnerId:req.user.partnerId,deletedAt:null,...(q?{[Op.or]:[{code:{[Op.iLike]:`%${q}%`}},{label:{[Op.iLike]:`%${q}%`}}]}:{})};
  const {rows,count}=await PartnerCode.findAndCountAll({where,attributes:["id","code","label","status","providerId","maxActivations","allowWebIssuance","expiresAt"],order:[["createdAt","DESC"]],limit:25,offset:(page-1)*25});
  const pools=await listCodeServerIds(rows.map(c=>c.id));
  const balances=await commerce.balancesForCodes(rows.map(c=>c.id));
  const activationUsage=rows.length?await (async()=>{
    const grouped=await Activation.findAll({where:{partnerCodeId:{[Op.in]:rows.map(c=>c.id)},status:{[Op.ne]:"revoked"}},
      attributes:["partnerCodeId",[fn("count",col("Activation.id")),"total"]],group:["partnerCodeId"],raw:true});
    return new Map(grouped.map(x=>[x.partnerCodeId,Number(x.total)]));
  })():new Map();
  res.set("Cache-Control","no-store").json({rows:rows.map(c=>({...c.toJSON(),serverIds:pools.get(c.id)||(c.providerId?[c.providerId]:[]),credits:balances.get(c.id)||{allocated:0,spent:0,available:0},activationCount:activationUsage.get(c.id)||0})),count,page,pageSize:25});
});
r.post("/servers",validate({body:srv}),async(req,res)=>res.status(201).json(await createProvider(req.user.partnerId,req.valid.body,actorOf(req),{max:50})));
r.get("/servers/:id/deletion-preview",validate({params:z.object({id:z.string().uuid()})}),async(req,res)=>res.set("Cache-Control","no-store").json(await providerDeletionPreview(req.user.partnerId,req.valid.params.id)));
r.delete("/servers/:id",macWriteLimiter,validate({params:z.object({id:z.string().uuid()}),body:deleteRequest}),async(req,res)=>res.json(await deleteProviderOperational(req.user.partnerId,req.valid.params.id,req.valid.body,actorOf(req))));
r.patch("/servers/:id",validate({params:z.object({id:z.string().uuid()}),body:partialInput(srv)}),async(req,res)=>res.json(await updateProvider(req.user.partnerId,req.valid.params.id,req.valid.body,actorOf(req))));
r.post("/codes",validate({body:z.object({code:z.string().trim().min(4).max(12).optional(),label:z.string().trim().max(120).optional(),providerId:z.string().uuid()})}),async(req,res)=>res.status(201).json(await partners.createCode(req.user.partnerId,req.valid.body,actorOf(req))));
r.get("/codes/:id/deletion-preview",validate({params:z.object({id:z.string().uuid()})}),async(req,res)=>res.set("Cache-Control","no-store").json(await codeDeletionPreview(req.user.partnerId,req.valid.params.id)));
r.delete("/codes/:id",macWriteLimiter,validate({params:z.object({id:z.string().uuid()}),body:deleteRequest}),async(req,res)=>res.json(await deleteCodeOperational(req.user.partnerId,req.valid.params.id,req.valid.body,actorOf(req))));
r.post("/codes/:id/revoke",validate({params:z.object({id:z.string().uuid()})}),async(req,res)=>{await partners.revokeCode(req.user.partnerId,req.valid.params.id,actorOf(req));res.status(204).end();});
r.put("/codes/:id/servers",validate({params:z.object({id:z.string().uuid()}),
  body:z.object({serverIds:z.array(z.string().uuid()).min(1)})}),
  async(req,res)=>res.json(await setCodeServers(req.user.partnerId,req.valid.params.id,req.valid.body.serverIds,actorOf(req))));
r.patch("/codes/:id",validate({params:z.object({id:z.string().uuid()}),body:z.object({providerId:z.string().uuid().optional(),label:z.string().trim().max(120).optional(),maxActivations:z.number().int().min(1).nullable().optional(),allowWebIssuance:z.boolean().optional(),expiresAt:z.coerce.date().nullable().optional()}).refine(b=>Object.keys(b).length>0)}),async(req,res)=>{const result=await partners.updateCode(req.user.partnerId,req.valid.params.id,req.valid.body,actorOf(req));invalidateServerPools(req.valid.params.id);res.json(result)});
export default r;
