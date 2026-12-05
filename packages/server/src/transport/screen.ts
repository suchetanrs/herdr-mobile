import type { ScreenAction, ScreenActionResult } from '@herdr-mobile/protocol';
import type { FastifyInstance } from 'fastify';
import { ScreenError, type ScreenMonitor } from '../screen/monitor.js';
import { WindowLimiter } from './files.js';

/** Lock/unlock requests per device per minute. */
const PER_MINUTE = 10;

/**
 * `POST /api/screen/lock` and `/api/screen/unlock` (behind the session and the cross-site guard of
 * transport/http.ts; JSON content type required so a plain cross-site form can't send one).
 */
export function registerScreenRoutes(app: FastifyInstance, opts: { monitor: ScreenMonitor; limiter?: WindowLimiter }): void {
  const limiter = opts.limiter ?? new WindowLimiter(PER_MINUTE, 60_000);
  app.post<{ Params: { action: string } }>('/api/screen/:action', { bodyLimit: 1024 }, async (req, reply): Promise<ScreenActionResult> => {
    reply.header('cache-control', 'no-store');
    const { action } = req.params;
    if (action !== 'lock' && action !== 'unlock') {
      reply.code(404);
      return { error: 'Not found' };
    }
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      reply.code(415);
      return { error: 'Send JSON' };
    }
    if (!limiter.allow(req.device?.id ?? 'local')) {
      reply.code(429);
      return { error: 'Too many requests; slow down' };
    }
    try {
      const state = await opts.monitor.act(action as ScreenAction, req.device?.name ?? 'this machine');
      return { ok: true, locked: state.locked };
    } catch (e) {
      if (e instanceof ScreenError) {
        reply.code(e.status);
        return { error: e.message };
      }
      req.log.error({ err: (e as Error).message }, 'screen action failed');
      reply.code(500);
      return { error: 'Something went wrong' };
    }
  });
}
