import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { validate } from '../../shared/validate.js';
import { actorOf } from '../../shared/audit.js';
import { TTL_MINUTES, previewBroadcast, sendBroadcast, listBroadcasts, cancelBroadcast, listTvMessages, deleteTvMessages } from './broadcast.service.js';

const sendBody = z.object({ text: z.string().trim().min(3).max(180), ttlMinutes: z.number().int().refine(v => TTL_MINUTES.includes(v)),
  requestId: z.string().uuid() });
/** `scopeOf(req)` devolve { global, partner } e SEMPRE vem do token (nunca do corpo da requisição). */
/** `history`: a lista traz também as mensagens enviadas a uma TV só, e a conta pode apagar o que enviou (painel Revenda Pro). */
export function broadcastRouter(scopeOf, { history = false } = {}) {
  const r = Router();
  const noStore = (res) => res.set('Cache-Control', 'no-store');
  r.get('/', async (req, res) => noStore(res).json(await (history ? listTvMessages : listBroadcasts)(actorOf(req))));
  r.get('/preview', async (req, res) => noStore(res).json(await previewBroadcast(scopeOf(req))));
  r.post('/', rateLimit({ windowMs: 10 * 60_000, limit: 6, keyGenerator: req => String(req.user?.id), standardHeaders: 'draft-7', legacyHeaders: false }),
    validate({ body: sendBody }), async (req, res) => {
      const b = req.valid.body;
      const out = await sendBroadcast({ scope: scopeOf(req), actor: actorOf(req), text: b.text, ttlMinutes: b.ttlMinutes, requestId: b.requestId });
      res.status(out.repeated ? 200 : 201).json(out);
    });
  r.post('/:id/cancel', validate({ params: z.object({ id: z.string().uuid() }) }), async (req, res) =>
    noStore(res).json(await cancelBroadcast({ actor: actorOf(req), id: req.valid.params.id })));
  if (history) {
    r.delete('/', async (req, res) => noStore(res).json(await deleteTvMessages({ actor: actorOf(req) })));
    r.delete('/:id', validate({ params: z.object({ id: z.string().uuid() }) }), async (req, res) =>
      noStore(res).json(await deleteTvMessages({ actor: actorOf(req), id: req.valid.params.id })));
  }
  return r;
}
