import type { ArchiveResult, World } from '@herdr-mobile/protocol';
import type { FastifyInstance } from 'fastify';
import type { ArchiveStore, Knows } from '../archive/store.js';
import type { Logger } from '../log.js';
import { WindowLimiter } from './files.js';

/** Archive/restore requests per device per minute. */
const PER_MINUTE = 60;

/**
 * `POST /api/archive` {kind: 'space' | 'agent', id, archived} (behind the session and the cross-site guard of
 * transport/http.ts; JSON content type required so a plain cross-site form can't send one). The id must exist in the
 * world now. Answers {ok: true}; the world patch (spaces' and terminals' `archived`) shows the result everywhere.
 */
export function registerArchiveRoutes(
  app: FastifyInstance,
  opts: { archive: ArchiveStore; world: () => World; knows?: Knows; logger?: Logger; limiter?: WindowLimiter },
): void {
  const limiter = opts.limiter ?? new WindowLimiter(PER_MINUTE, 60_000);
  app.post('/api/archive', { bodyLimit: 1024 }, async (req, reply): Promise<ArchiveResult> => {
    reply.header('cache-control', 'no-store');
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      reply.code(415);
      return { error: 'Send JSON' };
    }
    const device = req.device?.id ?? 'local';
    if (!limiter.allow(device)) {
      reply.code(429);
      return { error: 'Too many requests; slow down' };
    }
    const b = (req.body ?? {}) as { kind?: unknown; id?: unknown; archived?: unknown };
    if ((b.kind !== 'space' && b.kind !== 'agent') || typeof b.id !== 'string' || typeof b.archived !== 'boolean') {
      reply.code(400);
      return { error: 'Expected {kind: "space" | "agent", id, archived}' };
    }
    const world = opts.world();
    const exists = b.kind === 'space' ? Object.hasOwn(world.spaces, b.id) : Object.hasOwn(world.terminals, b.id);
    if (!exists) {
      reply.code(404);
      return { error: b.kind === 'space' ? 'No such space' : 'No such agent' };
    }
    try {
      await opts.archive.set(b.kind, b.id, b.archived, opts.knows);
    } catch (e) {
      opts.logger?.warn({ err: (e as Error).message }, 'archive write failed');
      reply.code(500);
      return { error: 'Couldn’t save that' };
    }
    opts.logger?.info({ device, kind: b.kind, id: b.id, archived: b.archived }, 'archive');
    return { ok: true };
  });
}
