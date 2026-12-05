import fs from 'node:fs';
import type { Socket } from 'node:net';
import { Readable } from 'node:stream';
import { FS_PATH_MAX, type FsError, type FsUploaded, type FsZipPlan } from '@herdr-mobile/protocol';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { contentDisposition, type FileBrowser, FsFailure, parseRange } from '../files/browse.js';
import { type FolderWalk, walkFolder, zipFolder } from '../files/folder.js';
import { saveUpload, uploadFailure, uploadName } from '../files/upload.js';
import { checkViewable, SNIFF_BYTES, type ViewCheck, viewCsp } from '../files/view.js';
import type { ZipProblem } from '../files/zipfile.js';
import type { Logger } from '../log.js';

/** Sliding-window counts per key (a device, or `local` for tools on this machine). */
export class WindowLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  allow(key: string): boolean {
    const t = this.now();
    const list = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (list.length >= this.max) {
      this.hits.set(key, list);
      return false;
    }
    list.push(t);
    this.hits.set(key, list);
    if (this.hits.size > 1000) for (const k of this.hits.keys()) if (k !== key) this.hits.delete(k);
    return true;
  }
}

export interface FileRouteLimits {
  /** Listings per device per minute. */
  listsPerMinute: number;
  /** Downloads started per device per 10 minutes. */
  downloadsPer10Min: number;
  /** Viewer requests (each range a player asks for) per device per 10 minutes. */
  viewsPer10Min: number;
  /** Downloads running at once, per device. */
  concurrentPerDevice: number;
  /** Downloads running at once, all devices. */
  concurrentTotal: number;
  /** Folder size counts (zip plans) per device per minute. */
  zipPlansPerMinute: number;
  /** Folder zips started per device per 10 minutes (one at a time per device). */
  zipsPer10Min: number;
  /** Folder zips running at once, all devices. */
  zipsTotal: number;
  /** Uploads running at once, per device. */
  uploadsPerDevice: number;
  /** Uploads running at once, all devices. */
  uploadsTotal: number;
  /** Uploads started per device per 10 minutes. */
  uploadsPer10Min: number;
  /** An upload that sends nothing for this long is dropped. */
  uploadIdleMs: number;
}

export const FILE_ROUTE_LIMITS: FileRouteLimits = {
  listsPerMinute: 240,
  downloadsPer10Min: 120,
  viewsPer10Min: 1200,
  concurrentPerDevice: 4,
  concurrentTotal: 8,
  zipPlansPerMinute: 60,
  zipsPer10Min: 30,
  zipsTotal: 2,
  uploadsPerDevice: 2,
  uploadsTotal: 4,
  uploadsPer10Min: 600,
  uploadIdleMs: 60_000,
};

/**
 * Sockets carrying an upload right now: exempt from the server's whole-request timeout (a big file over a
 * phone link takes minutes); app.ts's clientErrorHandler lets their timeout pass. An idle timer stands in.
 */
export const longRequests = new WeakSet<Socket>();

const keyOf = (req: FastifyRequest) => req.device?.id ?? 'local';

/**
 * The file browser over REST, behind the session and cross-site guard of transport/http.ts:
 * `GET /api/fs/list?path=&hidden=1&offset=` (a folder page, or a typed file's facts) and
 * `GET /api/fs/download?path=` (a regular file as an attachment, one byte range if asked) and
 * `GET /api/fs/view?path=` (the same, inline, only for files/view.ts's allowlist, sandboxed). Every download
 * and view is logged with its path (never its content). Folders download as zips (`/api/fs/zip`). The only
 * write: `POST /api/fs/upload?dir=&name=` saves a new file in a folder, never replacing one.
 */
export function registerFileRoutes(
  app: FastifyInstance,
  opts: { browser: FileBrowser; logger?: Logger; limits?: Partial<FileRouteLimits> },
): void {
  const limits = { ...FILE_ROUTE_LIMITS, ...opts.limits };
  const lists = new WindowLimiter(limits.listsPerMinute, 60_000);
  const downloads = new WindowLimiter(limits.downloadsPer10Min, 600_000);
  const views = new WindowLimiter(limits.viewsPer10Min, 600_000);
  const running = new Map<string, number>();
  let runningTotal = 0;

  const fail = (reply: FastifyReply, status: number, code: FsError['code'], error: string) => {
    reply.code(status).header('cache-control', 'no-store');
    return { error, code } satisfies FsError;
  };
  const failed = (reply: FastifyReply, e: unknown, req: FastifyRequest) => {
    if (e instanceof FsFailure) return fail(reply, e.status, e.code, e.message);
    req.log.error({ err: (e as Error).message }, 'file browser failed');
    return fail(reply, 500, 'not-found', 'Something went wrong reading that');
  };
  const typedPath = (q: unknown): string | null => (typeof q === 'string' && q.length <= FS_PATH_MAX * 3 ? q : null);

  app.get<{ Querystring: { path?: unknown; hidden?: unknown; offset?: unknown } }>('/api/fs/list', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    if (!lists.allow(keyOf(req))) {
      reply.header('retry-after', '60');
      return fail(reply, 429, 'busy', 'Too many lookups; slow down');
    }
    const typed = req.query.path === undefined ? '' : typedPath(req.query.path);
    if (typed === null) return fail(reply, 400, 'bad-path', 'That path is too long');
    const offset = Number(req.query.offset ?? 0);
    try {
      return await opts.browser.lookup(typed, {
        hidden: req.query.hidden === '1' || req.query.hidden === 'true',
        offset: Number.isSafeInteger(offset) && offset > 0 ? offset : 0,
      });
    } catch (e) {
      return failed(reply, e, req);
    }
  });

  /** Sends a file whole or one byte range: as an attachment, or (view) inline if it passes checkViewable. */
  const send = async (req: FastifyRequest<{ Querystring: { path?: unknown } }>, reply: FastifyReply, view: boolean) => {
    reply.header('cache-control', 'no-store');
    const key = keyOf(req);
    const typed = typedPath(req.query.path);
    if (!typed) return fail(reply, 400, 'bad-path', 'Which file?');
    if ((running.get(key) ?? 0) >= limits.concurrentPerDevice || runningTotal >= limits.concurrentTotal) {
      reply.header('retry-after', '5');
      return fail(reply, 429, 'busy', 'Too many downloads at once; wait for one to finish');
    }
    if (!(view ? views : downloads).allow(key)) {
      reply.header('retry-after', '60');
      return fail(reply, 429, 'busy', 'Too many downloads; wait a few minutes');
    }
    let file: Awaited<ReturnType<FileBrowser['open']>>;
    try {
      file = await opts.browser.open(typed);
    } catch (e) {
      return failed(reply, e, req);
    }
    const { handle, stat } = file;
    const size = stat.size;
    let type = 'application/octet-stream';
    if (view) {
      let check: ViewCheck;
      try {
        const head = Buffer.alloc(SNIFF_BYTES);
        const { bytesRead } = await handle.read(head, 0, SNIFF_BYTES, 0);
        check = checkViewable(file.name, size, head.subarray(0, bytesRead));
      } catch (e) {
        await handle.close().catch(() => {});
        return failed(reply, e, req);
      }
      if (!check.ok) {
        await handle.close().catch(() => {});
        return fail(reply, check.status, check.code, check.error);
      }
      type = check.type;
      reply.headers({ 'content-security-policy': viewCsp(check.kind), 'x-frame-options': check.kind === 'pdf' ? 'SAMEORIGIN' : 'DENY' });
    }
    const lastModified = stat.mtime.toUTCString();
    const ifRange = req.headers['if-range'];
    const range = ifRange && ifRange !== lastModified ? null : parseRange(req.headers.range, size);
    if (range === 'unsatisfiable') {
      await handle.close().catch(() => {});
      reply.header('content-range', `bytes */${size}`);
      return fail(reply, 416, 'bad-path', 'That part of the file doesn’t exist');
    }
    reply.headers({
      'content-type': type,
      'content-disposition': contentDisposition(file.name, view ? 'inline' : 'attachment'),
      'accept-ranges': 'bytes',
      'last-modified': lastModified,
      'x-content-type-options': 'nosniff',
    });
    const start = range ? range.start : 0;
    const end = range ? range.end : size - 1;
    opts.logger?.info(
      { device: req.device?.id ?? null, path: file.path, size, ...(range ? { range: `${start}-${end}` } : {}) },
      view ? 'file view' : 'file download',
    );
    running.set(key, (running.get(key) ?? 0) + 1);
    runningTotal++;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      running.set(key, Math.max(0, (running.get(key) ?? 1) - 1));
      if (running.get(key) === 0) running.delete(key);
      runningTotal--;
      handle.close().catch(() => {});
    };
    reply.raw.once('close', finish);
    if (range) reply.code(206).header('content-range', `bytes ${start}-${end}/${size}`);
    reply.header('content-length', String(size === 0 ? 0 : end - start + 1));
    if (size === 0) {
      finish();
      return reply.send('');
    }
    // The handle stays ours (autoClose off): `finish` closes it once the response is over, however it ends.
    const stream = handle.createReadStream({ start, end, autoClose: false });
    stream.once('error', finish);
    return reply.send(stream);
  };

  app.get<{ Querystring: { path?: unknown } }>('/api/fs/download', (req, reply) => send(req, reply, false));
  // A player asks for many ranges while seeking, hence its own (larger) budget.
  app.get<{ Querystring: { path?: unknown } }>('/api/fs/view', (req, reply) => send(req, reply, true));

  // --- Folders as zips: a count first (the confirm sheet), then the zip, streamed (nothing on disk, no size limit). ---
  const plans = new WindowLimiter(limits.zipPlansPerMinute, 60_000);
  const zips = new WindowLimiter(limits.zipsPer10Min, 600_000);
  const zipping = new Set<string>();

  type ZipQuery = { Querystring: { path?: unknown; skipIgnored?: unknown } };
  /** The folder asked for (real path), or a refusal. */
  const folderOf = async (typed: string, pseudo = 'System folders (/proc, /sys, /dev) can’t be zipped'): Promise<string> => {
    const real = await opts.browser.resolve(typed);
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(real);
    } catch {
      throw new FsFailure(404, 'not-found', 'No such folder');
    }
    if (!st.isDirectory()) throw new FsFailure(400, 'not-dir', 'That is a file, not a folder');
    if (opts.browser.isPseudo(real)) throw new FsFailure(400, 'not-regular', pseudo);
    return real;
  };
  /** Aborted when the client goes away before the answer is sent. */
  const gone = (reply: FastifyReply) => {
    const ac = new AbortController();
    reply.raw.once('close', () => ac.abort());
    return ac.signal;
  };
  const skipIgnoredOf = (q: unknown) => q === '1' || q === 'true';

  app.get<ZipQuery>('/api/fs/zip/plan', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    if (!plans.allow(keyOf(req))) {
      reply.header('retry-after', '60');
      return fail(reply, 429, 'busy', 'Too many lookups; slow down');
    }
    const typed = typedPath(req.query.path);
    if (!typed) return fail(reply, 400, 'bad-path', 'Which folder?');
    const signal = gone(reply);
    try {
      const root = await folderOf(typed);
      const w = await walkFolder(opts.browser, root, { skipIgnored: skipIgnoredOf(req.query.skipIgnored), collect: false, signal });
      return {
        kind: 'zip-plan',
        path: w.root,
        name: w.name,
        files: w.count,
        bytes: w.bytes,
        truncated: w.truncated !== false,
        skipped: w.skipped.length,
        inRepo: w.inRepo,
        skipIgnored: w.skipIgnored,
      } satisfies FsZipPlan;
    } catch (e) {
      if (signal.aborted) return reply;
      return failed(reply, e, req);
    }
  });

  app.get<ZipQuery>('/api/fs/zip', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const key = keyOf(req);
    const typed = typedPath(req.query.path);
    if (!typed) return fail(reply, 400, 'bad-path', 'Which folder?');
    if (zipping.has(key) || zipping.size >= limits.zipsTotal) {
      reply.header('retry-after', '10');
      return fail(reply, 429, 'busy', 'A zip is already being made; wait for it to finish');
    }
    if (!zips.allow(key)) {
      reply.header('retry-after', '60');
      return fail(reply, 429, 'busy', 'Too many zips; wait a few minutes');
    }
    zipping.add(key);
    let released = false;
    const release = () => {
      if (!released) zipping.delete(key);
      released = true;
    };
    const signal = gone(reply);
    let w: FolderWalk;
    try {
      const root = await folderOf(typed);
      w = await walkFolder(opts.browser, root, {
        skipIgnored: skipIgnoredOf(req.query.skipIgnored),
        collect: true,
        // The plan's count may stop early; the zip itself takes everything, however long the walk.
        maxEntries: Number.POSITIVE_INFINITY,
        timeMs: Number.POSITIVE_INFINITY,
        signal,
      });
    } catch (e) {
      release();
      if (signal.aborted) return reply;
      return failed(reply, e, req);
    }
    const device = req.device?.id ?? null;
    opts.logger?.info({ device, path: w.root, files: w.count, bytes: w.bytes, skipIgnored: w.skipIgnored }, 'folder zip');
    const problems: ZipProblem[] = [];
    let complete = false;
    const body = Readable.from(
      (async function* () {
        yield* zipFolder(w, problems);
        complete = true;
      })(),
      { objectMode: false },
    );
    reply.raw.once('close', () => {
      release();
      body.destroy();
      opts.logger?.info({ device, path: w.root, skipped: problems.length, complete }, complete ? 'folder zip sent' : 'folder zip stopped');
    });
    reply.headers({
      'content-type': 'application/zip',
      'content-disposition': contentDisposition(`${w.name}.zip`),
      'x-content-type-options': 'nosniff',
    });
    return reply.send(body);
  });

  // --- Uploads: the raw file as the body (no multipart), streamed to a temp file beside the final one. ---
  const uploadsRate = new WindowLimiter(limits.uploadsPer10Min, 600_000);
  const uploading = new Map<string, number>();
  let uploadingTotal = 0;

  app.register(async (scope) => {
    // Any body type, left unread: the route streams it to disk itself (no buffering, no size limit).
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, _payload, done) => done(null, undefined));

    scope.post<{ Querystring: { dir?: unknown; name?: unknown } }>('/api/fs/upload', async (req, reply) => {
      reply.header('cache-control', 'no-store');
      // A refusal answers before the body is read: close the connection rather than read a big body for nothing.
      const refuse = (status: number, code: FsError['code'], error: string) => {
        reply.header('connection', 'close');
        return fail(reply, status, code, error);
      };
      const key = keyOf(req);
      if ((uploading.get(key) ?? 0) >= limits.uploadsPerDevice || uploadingTotal >= limits.uploadsTotal) {
        reply.header('retry-after', '5');
        return refuse(429, 'busy', 'Too many uploads at once; wait for one to finish');
      }
      if (!uploadsRate.allow(key)) {
        reply.header('retry-after', '60');
        return refuse(429, 'busy', 'Too many uploads; wait a few minutes');
      }
      const typedDir = typedPath(req.query.dir);
      if (!typedDir) return refuse(400, 'bad-path', 'Which folder?');
      const name = typeof req.query.name === 'string' ? uploadName(req.query.name) : null;
      if (!name) return refuse(400, 'bad-name', 'That file name can’t be used');
      let dir: string;
      try {
        dir = await folderOf(typedDir, 'Files can’t be saved in system folders (/proc, /sys, /dev)');
        await fs.promises.access(dir, fs.constants.W_OK);
      } catch (e) {
        const f = e instanceof FsFailure ? e : uploadFailure(e);
        return refuse(f.status, f.code, f.message);
      }

      uploading.set(key, (uploading.get(key) ?? 0) + 1);
      uploadingTotal++;
      const socket = req.raw.socket;
      longRequests.add(socket);
      let received = 0;
      let idle: NodeJS.Timeout | undefined;
      const stopIdle = () => clearTimeout(idle);
      const armIdle = () => {
        stopIdle();
        idle = setTimeout(() => req.raw.destroy(new Error('upload idle')), limits.uploadIdleMs);
        idle.unref();
      };
      armIdle();
      const device = req.device?.id ?? null;
      const isPrivate = opts.browser.privateCheck();
      try {
        const saved = await saveUpload({
          dir,
          name,
          source: req.raw,
          onData: (n) => {
            received += n;
            armIdle();
          },
          skip: isPrivate,
        });
        opts.logger?.info({ device, dir, name: saved.name, bytes: saved.bytes }, 'file upload');
        reply.code(201);
        return { kind: 'uploaded', ...saved } satisfies FsUploaded;
      } catch (e) {
        opts.logger?.info({ device, dir, name, bytes: received, reason: (e as Error).message }, 'file upload stopped');
        if (req.raw.destroyed || socket.destroyed) return reply;
        const f = uploadFailure(e);
        if (f.status === 500) req.log.error({ err: (e as Error).message }, 'upload failed');
        return refuse(f.status, f.code, f.message);
      } finally {
        stopIdle();
        longRequests.delete(socket);
        uploading.set(key, Math.max(0, (uploading.get(key) ?? 1) - 1));
        if (uploading.get(key) === 0) uploading.delete(key);
        uploadingTotal--;
      }
    });
  });
}
