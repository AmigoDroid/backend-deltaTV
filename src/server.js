import { env } from "./config/env.js";
import { proxyConfigurationWarnings } from "./shared/proxy-config.js";
import { sequelize } from "./db/sequelize.js";
import { verifyRequiredSchema } from "./db/schema-preflight.js";
import { createApp } from "./app.js";
import { startScheduler } from "./jobs/scheduler.js";
import { beforeRestore, recover as recoverBackup } from "./modules/backup/backup.service.js";
import { startPresence, stopPresence, countOnline } from "./modules/devices/presence.js";
import { attachRealtime, broadcastDevicePresence } from "./realtime/socket.js";
import { startDeviceChangeBus, stopDeviceChangeBus } from "./realtime/change-bus.js";
import { broadcastDeviceHint } from "./realtime/device-channel.js";
import { clearResolutionCache } from "./modules/provider-monitor/resolve.service.js";
import { clearMirrorAuth } from "./modules/mirror/mirror.cache.js";
import { clearMediaResolutionCache } from "./shared/nginx-media.js";
import dotenv from "dotenv";
import { pruneRemoteCommands } from './realtime/remote-control.service.js';
import { cleanupDeviceFailover } from './modules/provider-monitor/device-failover.service.js';
import {startPortalUsageMeter,stopPortalUsageMeter} from "./modules/partner-portal-usage/meter.js";
import { apiServerNotice } from "./modules/revenda-pro/panel-api-server.js";
import { startProviderMonitor,stopProviderMonitor } from "./modules/provider-monitor/monitor.service.js";
dotenv.config();

await sequelize.authenticate();
if (await recoverBackup().catch((e) => { console.warn("[backup]", e.message); return false; })) { console.log("[backup] chaves do backup colocadas; reiniciando"); process.exit(0); }
await verifyRequiredSchema(sequelize);
const app = createApp();
const server = app.listen(env.port, env.bindHost, () => {
  console.log(`API de licenciamento em ${env.bindHost}:${env.port} (${env.nodeEnv}); trust proxy=${String(env.trustProxy)}`);
  for (const warning of proxyConfigurationWarnings(env)) console.warn(`[proxy] ${warning}`);
  const panelApi = apiServerNotice(); if (panelApi) console[panelApi.ok ? "log" : "warn"](`[painel-api] ${panelApi.text}`);
});
const stopRealtime = attachRealtime(server);
startDeviceChangeBus(msg => {
  if (msg.topic === "dns-failover") {
    clearResolutionCache();
    clearMirrorAuth();
    clearMediaResolutionCache();
  }
  broadcastDeviceHint(msg, false);
});
// Envio de APKs grandes (painel admin → Downloads): o padrão do Node (5 min para receber a requisição inteira) corta
// uploads em conexões lentas. Configurável: DOWNLOAD_UPLOAD_TIMEOUT_MIN (padrão 30).
server.requestTimeout = (Number.parseInt(process.env.DOWNLOAD_UPLOAD_TIMEOUT_MIN ?? "", 10) || 30) * 60_000;
// O flush da presença roda em TODA instância (não depende do scheduler): cada processo grava os sinais que recebeu.
startPresence();
startPortalUsageMeter();
// Publica somente mudanças de contagem. O prazo de expiração dos heartbeats também
// é observado, mesmo quando nenhum aparelho faz nova requisição.
let previousOnline = null;
let checkingOnline = false;
async function publishOnlineIfChanged() {
  if (checkingOnline) return;
  checkingOnline = true;
  try {
    const count = await countOnline();
    if (count !== previousOnline) {
      previousOnline = count;
      broadcastDevicePresence(count, env.presenceWindowSeconds);
    }
  } catch (err) { console.warn("[device-presence-ws]", err.message); }
  finally { checkingOnline = false; }
}
void publishOnlineIfChanged();
const devicePresenceTimer = setInterval(() => { void publishOnlineIfChanged(); }, 10000);
devicePresenceTimer.unref();
const remotePruneTimer = setInterval(() => {
  void pruneRemoteCommands().catch(e => console.warn('[remote-command] cleanup',e.message));
  void cleanupDeviceFailover().catch(e => console.warn('[failover] cleanup',e.message));
}, 24*60*60*1000);
remotePruneTimer.unref();
let stopScheduler = () => {};
if (env.enableScheduler) {
  stopScheduler = startScheduler(); startProviderMonitor();
}

// Restauração de backup: para tudo que usa o banco antes de ele ser trocado. Depois o processo termina, e o PM2 sobe de novo.
beforeRestore(async () => {
  clearInterval(devicePresenceTimer); clearInterval(remotePruneTimer); stopScheduler(); stopProviderMonitor(); stopRealtime();
  await stopDeviceChangeBus().catch(() => {}); await stopPortalUsageMeter().catch(() => {}); await stopPresence();
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    clearInterval(devicePresenceTimer);
    clearInterval(remotePruneTimer);
    stopScheduler();
    stopProviderMonitor();
    stopRealtime();
    server.close(async () => {
      await stopDeviceChangeBus();
      try { await stopPortalUsageMeter(); } catch(e) { console.error('[portal-usage] flush final falhou:',e.message); }
      await stopPresence(); // grava os últimos sinais antes de fechar o banco
      await sequelize.close();
      process.exit(0);
    });
  });
}
