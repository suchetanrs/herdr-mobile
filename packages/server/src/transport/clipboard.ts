import type { ClipboardResult } from '@herdr-mobile/protocol';
import type { FastifyInstance } from 'fastify';
import { ClipboardError, type ClipboardReader } from '../clipboard/clipboard.js';
import type { Logger } from '../log.js';
import { WindowLimiter } from './files.js';

/** Clipboard reads per device per minute. */
const PER_MINUTE = 30;

/**
 * `GET /api/clipboard`: the laptop's clipboard text, read when asked (behind the session and the cross-site guard of
 * transport/http.ts). Reads at the same moment share one xclip run. Logs only that it was read and how many bytes.
 */
export function registerClipboardRoutes(
  app: FastifyInstance,
  opts: { reader: ClipboardReader; logger?: Logger; limiter?: WindowLimiter },
): void {
  const limiter = opts.limiter ?? new WindowLimiter(PER_MINUTE, 60_000);
  let pending: Promise<ClipboardResult> | null = null;
  app.get('/api/clipboard', async (req, reply): Promise<ClipboardResult> => {
    reply.header('cache-control', 'no-store');
    const device = req.device?.id ?? 'local';
    if (!limiter.allow(device)) {
      reply.code(429).header('retry-after', '10');
      return { error: 'Too many requests; slow down' };
    }
    try {
      pending ??= opts.reader.read().finally(() => {
        pending = null;
      });
      const result = await pending;
      opts.logger?.debug(
        { device, ...('text' in result ? { bytes: result.bytes, truncated: result.truncated === true } : { empty: 'empty' in result }) },
        'clipboard read',
      );
      return result;
    } catch (e) {
      const message = e instanceof ClipboardError ? e.message : 'Couldn’t read the clipboard';
      opts.logger?.warn({ device, err: message }, 'clipboard read failed');
      reply.code(503);
      return { error: message };
    }
  });
}
