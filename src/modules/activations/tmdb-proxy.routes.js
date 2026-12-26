/** Proxy TMDB restrito, com chave somente no backend e consultas autenticadas. */
import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../shared/validate.js';
import { AppError } from '../../shared/errors.js';
import { requireDevice } from '../access/access.middleware.js';
import { getTmdbToken, tmdbRequest } from '../settings/tmdb-settings.service.js';

export const tmdbProxy = Router();
const query = validate({ query: z.object({
  path: z.string().trim().regex(/^(configuration|search\/(movie|tv)|(movie|tv)\/[1-9]\d{0,12}(\/(recommendations|similar))?|tv\/[1-9]\d{0,12}\/season\/\d{1,3}|watch\/providers\/(movie|tv)|trending\/(movie|tv)\/(day|week)|(movie|tv)\/(popular|top_rated))$/),
  query: z.string().max(500).optional(),
}).strict() });
const cache = new Map();
const budget = new Map();
const CAP = 1500;
const MAX_UPSTREAM_CONCURRENT = 10;
let upstreamActive = 0;
let lastTrim = 0;

tmdbProxy.get('/', requireDevice('device'), query, async (req, res) => {
  const token = await getTmdbToken();
  if (!token) throw new AppError(503, 'TMDB_NOT_CONFIGURED', 'Metadados TMDB indisponíveis.');
  const params = new URLSearchParams(String(req.valid.query.query || '').replace(/^&/, ''));
  const destination = new URL(`https://api.themoviedb.org/3/${req.valid.query.path}`);
  for (const [key, value] of params) {
    if (!['language', 'query', 'include_adult', 'page', 'watch_region'].includes(key) || value.length > 160) throw new AppError(422,'INVALID_TMDB_QUERY','Consulta TMDB inválida.');
    destination.searchParams.set(key, value);
  }
  const key = destination.pathname + destination.search;
  const now = Date.now();
  if (cache.has(key) && cache.get(key).expires > now) {
    return res.set('Cache-Control','private, max-age=3600').json(cache.get(key).body);
  }
  const id = String(req.device.activation.id);
  const allowed = budget.get(id) || { until: now + 60000, used: 0 };
  if (allowed.until <= now) { allowed.until = now + 60000; allowed.used = 0; }
  if (++allowed.used > 15) throw new AppError(429, 'TMDB_LIMIT', 'Muitas consultas TMDB.');
  budget.set(id, allowed);
  if (now - lastTrim > 60000) {
    lastTrim = now;
    for (const [k, v] of budget) if (v.until < now) budget.delete(k);
    for (const [k, v] of cache) if (v.expires < now) cache.delete(k);
  }
  if (upstreamActive >= MAX_UPSTREAM_CONCURRENT) throw new AppError(429, 'TMDB_BUSY', 'Serviço de metadados ocupado.');
  upstreamActive++;
  try {
    const reply = await tmdbRequest(destination, token);
    if (!reply.ok) {
      // 401/403 do TMDB é chave ruim no servidor; repassar faria a TV achar que a sessão dela expirou.
      const status = reply.status === 401 || reply.status === 403 ? 502 : reply.status;
      return res.status(status).set('Cache-Control','no-store').json({ status, message: 'TMDB indisponível' });
    }
    const contentLength = Number(reply.headers.get('content-length') || 0);
    if (contentLength > 600_000) throw new Error('Oversized TMDB response');
    const raw = await reply.text();
    if (raw.length > 600_000) throw new Error('Oversized TMDB response');
    const body = JSON.parse(raw);
    if (cache.size >= CAP && !cache.has(key)) cache.delete(cache.keys().next().value);
    cache.set(key, { body, expires: now + 86400000 });
    return res.set('Cache-Control','private, max-age=3600').json(body);
  } catch {
    throw new AppError(502, 'TMDB_UNAVAILABLE', 'Não foi possível consultar o TMDB.');
  } finally { upstreamActive--; }
});
