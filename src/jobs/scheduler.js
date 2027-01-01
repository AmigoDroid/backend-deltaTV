import { reconcile as reconcilePix } from "../modules/pix/pix.service.js";
import { reconcilePending as reconcileMasterPix } from "../modules/distribution/master-pix.service.js";
import { reconcile as reconcileAdminPayments } from "../modules/admin-payments/admin-payments.service.js";
import { generateForAll, sweepDelinquency, lastClosedCompetence, recoverMissedInvoices } from "../modules/billing/billing.service.js";
import { startMailWorker } from "../modules/mail/mail.worker.js";
import {cleanupUsage} from "../modules/partner-portal-usage/usage.service.js";
import {sweepExpiredCommercialInvites} from "../modules/partner-portal-sales/invitations.service.js";
import { reconcileOrders } from "../modules/revenda-pro/network.service.js";
import * as renewJobs from "../modules/whatsapp/renew.service.js";

// Rotina horária e idempotente: gera a cobrança do mês e aplica a política de inadimplência.
export async function runBillingJobs({ recovery = false } = {}) {
  // A verificação diária recupera meses não faturados após períodos de offline.
  // A execução horária continua leve, apurando somente a última competência.
  const lookback = Number.parseInt(process.env.BILLING_RECOVERY_MONTHS ?? "6", 10);
  const invoices = recovery ? await recoverMissedInvoices({ months: Math.max(1, Math.min(60, lookback || 6)),
      graceDays: Number.parseInt(process.env.BILLING_RECOVERY_GRACE_DAYS ?? "7", 10) || 7 })
    : await generateForAll(lastClosedCompetence());
  if (recovery && invoices.failed) console.error(`[jobs] falhas na recuperação de ${invoices.failed} competência(s):`,
    invoices.results.filter((r) => !r.ok));
  const sweep = await sweepDelinquency();
  console.log(`[jobs] faturas criadas: ${invoices.created}; vencidas: ${sweep.markedOverdue}; parcerias suspensas: ${sweep.suspended.length}`);
}

// Conciliação do Pix a cada 2 min: confirma pagamentos cujo webhook se perdeu e expira QR Codes vencidos.
export async function runPixJobs() {
  const r = await reconcilePix();
  const m = await reconcileMasterPix();
  if (m.checked || m.errors) console.log(`[jobs] pix master: ${m.checked} conferidos, ${m.paid} pagos, ${m.errors} erros`);
  const a = await reconcileAdminPayments();
  if (a.checked) console.log(`[jobs] pagamentos de admins: ${a.checked} conferidos, ${a.paid} pagos`);
  if (r.checked || r.paid || r.expired) console.log(`[jobs] pix conferidos: ${r.checked}; pagos: ${r.paid}; expirados: ${r.expired}`);
}

export function startScheduler() {
  let stopped = false;
  const timers = [];
  const after = (fn,ms) => {const handle=setTimeout(()=>{if(!stopped)fn();},ms);handle.unref?.();timers.push(handle);};
  const every = (fn,ms) => {const handle=setInterval(()=>{if(!stopped)fn();},ms);handle.unref?.();timers.push(handle);};
  let billingRunning = false;
  const safe = async (recovery = false) => {
    if (stopped || billingRunning) return;
    billingRunning = true;
    try { await runBillingJobs({ recovery }); }
    catch (e) { console.error("[jobs] falha:", e.message); }
    finally { billingRunning = false; }
  };
  after(() => { void safe(true); }, 15_000);
  every(() => { void safe(false); }, 60 * 60 * 1000);
  every(() => { void safe(true); }, 24 * 60 * 60 * 1000);
  // Renovação pelo WhatsApp: confere Pix pendentes a cada minuto; lembretes de vencimento a cada 30 min (só 9h–20h).
  const safeRenew = () => renewJobs.pollPending().catch((e) => console.warn("[jobs] renovação WhatsApp:", e.message));
  after(safeRenew, 30_000);
  every(safeRenew, 60 * 1000);
  // Sigma residencial: PC que caiu no meio de uma tarefa não deixa pagamento sem resposta.
  const safeSigma = () => import("../modules/revenda-pro/integracao-sigma.service.js").then((m) => m.sweepLost()).catch((e) => console.warn("[jobs] fila do Sigma:", e.message));
  after(safeSigma, 40_000);
  every(safeSigma, 60 * 1000);
  const safeSync = () => import("../modules/whatsapp/bot.service.js").then((m) => m.syncAllBots()).catch((e) => console.warn("[jobs] sync WhatsApp:", e.message));
  after(safeSync, 45_000);
  every(safeSync, 5 * 60 * 1000);
  // Fotos dos clientes: deixa os links prontos antes de a revenda abrir a tela.
  const safePhotos = () => import("../modules/whatsapp/photos.service.js").then((m) => m.preloadPhotos()).catch((e) => console.warn("[jobs] fotos WhatsApp:", e.message));
  after(safePhotos, 60_000);
  every(safePhotos, 5 * 60 * 1000);
  const safeReminders = () => renewJobs.sendReminders().catch((e) => console.warn("[jobs] lembretes WhatsApp:", e.message));
  after(safeReminders, 90_000);
  every(safeReminders, 30 * 60 * 1000);
  const safePix = () => runPixJobs().catch((e) => console.error("[jobs] pix falhou:", e.message));
  after(safePix, 20_000);
  every(safePix, 2 * 60 * 1000);
  // Revenda Pro: entrega pedidos pagos cujo aviso se perdeu ou que esperavam quem vendeu ter crédito.
  const safeOrders = () => reconcileOrders().then((r) => { if (r.paid) console.log(`[jobs] pedidos Revenda Pro: ${r.checked} conferidos, ${r.paid} entregues`); })
    .catch((e) => console.warn("[jobs] pedidos Revenda Pro:", e.message));
  after(safeOrders, 35_000);
  every(safeOrders, 2 * 60 * 1000);
  // Expira reservas comerciais a cada 5 minutos. Nunca afeta licenças de TV.
  let commercialSweepRunning=false;
  const commercialSweep=async()=>{
    if(stopped || commercialSweepRunning)return;
    commercialSweepRunning=true;
    try{const result=await sweepExpiredCommercialInvites();if(result.expired)console.info(`[portal-sales] ${result.expired} convites vencidos: estoque devolvido`);}
    catch(e){console.warn('[portal-sales] expiração de convites falhou:',e.message)}
    finally{commercialSweepRunning=false;}
  };
  after(()=>void commercialSweep(),25_000);
  every(()=>void commercialSweep(),5*60*1000);
  // Limpa apenas os agregados antigos: não altera contratos ou ativações.
  const usageCleanup=()=>cleanupUsage().catch(e=>console.warn('[portal-usage] retenção:',e.message));
  after(usageCleanup,50_000);
  every(usageCleanup,24*60*60*1000);
  // Tema dos apps: apaga uma vez por dia as imagens que nenhum tema usa mais.
  const themeCleanup=()=>import("../modules/app-theme/theme.service.js").then((m)=>m.cleanupThemes())
    .then((r)=>{if(r.images||r.loose)console.log(`[jobs] temas: ${r.images} imagens sem uso e ${r.loose} arquivos soltos apagados`);})
    .catch(e=>console.warn('[jobs] limpeza de temas:',e.message));
  after(themeCleanup,120_000);
  every(themeCleanup,24*60*60*1000);
  // Revenda Pro: apaga as revendas vencidas das redes que ligaram a limpeza automática (uma vez no dia marcado, depois das 4h).
  const revendaCleanup=()=>import("../modules/revenda-pro/cleanup.service.js").then((m)=>m.runDueCleanups())
    .then((r)=>{for(const x of r)if(x.deleted||x.failed)console.log(`[jobs] limpeza de revendas (${x.owner||'DeltaTV'}): ${x.deleted} apagadas, ${x.failed} falhas`);})
    .catch(e=>console.warn('[jobs] limpeza de revendas:',e.message));
  after(revendaCleanup,150_000);
  every(revendaCleanup,60*60*1000);
  // Revenda Pro: avisa quem tem painel IPTV extra a vencer, vencido ou pausado (cada aviso sai uma vez por vencimento).
  const extraPanels=()=>import("../modules/revenda-pro/extra-panel.service.js").then((m)=>m.remindExtras()).catch(e=>console.warn('[jobs] painel extra:',e.message));
  after(extraPanels,180_000);
  every(extraPanels,60*60*1000);
  // Revenda Pro: compara o vencimento das fichas com o painel IPTV (cada cliente a cada 12 h, aos poucos).
  const dueChecks=()=>import("../modules/revenda-pro/due-sync.service.js").then((m)=>m.runDueChecks()).catch(e=>console.warn('[jobs] vencimentos:',e.message));
  after(dueChecks,240_000);
  every(dueChecks,30*60*1000);
  // Livro financeiro: copia os pagamentos de hora em hora, mesmo sem ninguém abrir o balanço.
  const financeBook=()=>import("../modules/finance-report/finance-report.service.js").then((m)=>m.keepBook()).catch(e=>console.warn('[jobs] livro financeiro:',e.message));
  after(financeBook,70_000);
  every(financeBook,60*60*1000);
  // Histórico que só crescia: sessões vencidas e registros técnicos antigos (history-cleanup.js diz o que sai e o que fica).
  const historyCleanup=()=>import("./history-cleanup.js").then((m)=>m.cleanHistory())
    .then((r)=>{if(Object.keys(r).length)console.log('[jobs] limpeza do histórico:',JSON.stringify(r));})
    .catch(e=>console.warn('[jobs] limpeza do histórico:',e.message));
  after(historyCleanup,600_000);
  every(historyCleanup,24*60*60*1000);
  // Backup automático: um por dia, de madrugada (só com a senha do backup criada no painel do admin).
  const backup=()=>import("../modules/backup/backup.service.js").then((m)=>m.autoTick()).catch(e=>console.warn('[jobs] backup:',e.message));
  after(backup,330_000);
  every(backup,10*60*1000);
  startMailWorker(); // fila de e-mails (só age se SMTP_HOST/MAIL_FROM estiverem definidos)
  return () => {stopped=true;for(const handle of timers){clearInterval(handle);clearTimeout(handle);}};
}
