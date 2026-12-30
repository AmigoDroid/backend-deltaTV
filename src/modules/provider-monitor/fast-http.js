import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { monitorProbeUrl } from './url-utils.js';
import { isReachableHttpStatus } from './probe-policy.js';
import { addressBook } from './probe-address.js';

const LATE = 'Timeout da sondagem HTTP';

// O lookup injetado em produção é safeLookup. O transporte usa exatamente os
// endereços validados, mantendo hostname/Host e SNI para o provedor HTTPS.
export function createFastHttp(lookup, slowMs) {
  const book = addressBook(lookup);
  return function probe(raw, timeoutMs = 2000) {
    const start = performance.now();
    return new Promise(resolve => {
      let request, finished = false, address, host, naming = false;
      const finish = (good, status, error) => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        if (!good && status === null && host) book.failed(host);
        const latencyMs = Math.round(performance.now()-start);
        resolve({good, status, error, address, latencyMs, slow:good && latencyMs > slowMs, sampledAt:new Date(),
          // Ainda procurando o endereço pelo nome: não chegou a falar com o DNS, então não prova nada.
          ...(naming && error === LATE && {pending:true})});
      };
      const deadline = setTimeout(() => {
        finish(false, null, LATE);
        request?.destroy();
      }, timeoutMs);
      (async () => {
        const target = monitorProbeUrl(raw);
        host = target.hostname.replace(/^\[|\]$/g, '');
        naming = true;
        const rows = await book.get(host);
        naming = false;
        if (finished) return;
        address = rows[0].address;
        if (!isIP(address)) throw new Error('Endereço inválido');
        const client = target.protocol === 'https:' ? https : http;
        request = client.request(target, {
          agent:false, method:'GET',
          lookup:(_host, options, cb) => options.all ? cb(null, rows) : cb(null, address, rows[0].family),
          headers:{'User-Agent':'DeltaTV-Monitor/3.0', Accept:'*/*', Connection:'close'}
        }, res => {
          address = res.socket?.remoteAddress || address;
          const good = isReachableHttpStatus(res.statusCode);
          finish(good, res.statusCode, good ? null : 'HTTP '+res.statusCode);
          res.destroy();
        });
        request.once('error', err => finish(false, null, err.message.slice(0,160)));
        request.end();
      })().catch(err => finish(false, null, err.message.slice(0,160)));
    });
  };
}
