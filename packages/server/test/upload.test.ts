// Uploads (task 47): file names, folder checks, never overwriting, temp files, streaming, auth.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { FsUploaded } from '@herdr-mobile/protocol';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileBrowser } from '../src/files/browse.js';
import { cutUtf8, NAME_MAX_BYTES, numberedName, uploadName } from '../src/files/upload.js';
import { type FileRouteLimits, registerFileRoutes } from '../src/transport/files.js';
import { startBridge } from './helpers/bridge.js';
import { rmDir, sleep, tmpDir, until } from './helpers/tmp.js';

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

describe('uploadName / numberedName', () => {
  it('keeps the last part only, drops control characters, refuses empty, . and ..', () => {
    expect(uploadName('photo.jpg')).toBe('photo.jpg');
    expect(uploadName('../../etc/passwd')).toBe('passwd');
    expect(uploadName('/abs/path/x.png')).toBe('x.png');
    expect(uploadName('C:\\fakepath\\IMG_0001.HEIC')).toBe('IMG_0001.HEIC');
    expect(uploadName('a\u0000b\nc\u007f.txt')).toBe('abc.txt');
    expect(uploadName('  spaced name.txt  ')).toBe('spaced name.txt');
    expect(uploadName('résumé ö.pdf')).toBe('résumé ö.pdf');
    for (const bad of ['', '   ', '.', '..', 'dir/', 'dir/..', '\u0000', '\n..\n']) expect(uploadName(bad), JSON.stringify(bad)).toBeNull();
    expect(uploadName('...')).toBe('...');
    expect(uploadName('.bashrc')).toBe('.bashrc');
  });

  it('caps names at 255 UTF-8 bytes, cutting before the extension and never inside a character', () => {
    const long = `${'é'.repeat(300)}.jpeg`;
    const n = uploadName(long) as string;
    expect(bytes(n)).toBeLessThanOrEqual(NAME_MAX_BYTES);
    expect(n.endsWith('.jpeg')).toBe(true);
    expect(n).toBe(`${'é'.repeat(125)}.jpeg`);
    expect(uploadName('a'.repeat(400))).toBe('a'.repeat(255));
    // A "extension" too long to be one is cut like the rest.
    const tail = uploadName(`x.${'y'.repeat(300)}`) as string;
    expect(bytes(tail)).toBe(255);
    expect(cutUtf8('😀😀', 5)).toBe('😀');
  });

  it('numbers before the extension, within the cap', () => {
    expect(numberedName('a.txt', 0)).toBe('a.txt');
    expect(numberedName('a.txt', 1)).toBe('a (1).txt');
    expect(numberedName('a.tar.gz', 2)).toBe('a.tar (2).gz');
    expect(numberedName('.bashrc', 1)).toBe('.bashrc (1)');
    expect(numberedName('noext', 12)).toBe('noext (12)');
    const full = `${'b'.repeat(251)}.png`;
    const n = numberedName(full, 3);
    expect(bytes(n)).toBe(255);
    expect(n.endsWith(' (3).png')).toBe(true);
  });
});

let dir = '';
let home = '';
let cfg = '';
let diag = '';
let proj = '';
let browser: FileBrowser;

beforeEach(() => {
  dir = fs.realpathSync(tmpDir('upload'));
  home = path.join(dir, 'home');
  cfg = path.join(home, '.config', 'herdr-mobile');
  diag = path.join(home, '.local', 'state', 'diag.jsonl');
  proj = path.join(home, 'proj');
  fs.mkdirSync(cfg, { recursive: true });
  fs.mkdirSync(path.dirname(diag), { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(cfg, 'token'), 'secret-token');
  fs.writeFileSync(path.join(proj, 'a.txt'), 'original');
  browser = new FileBrowser({ home, privateDirs: [cfg], privateFiles: [diag] });
});
afterEach(() => {
  try {
    fs.chmodSync(path.join(proj, 'ro'), 0o755);
  } catch {}
  rmDir(dir);
});

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}
function post(base: string, p: string, body: Buffer | string | null, headers: Record<string, string> = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const [host, port] = base.split(':');
    const r = http.request(
      { host, port: Number(port), path: p, method: 'POST', headers: { 'content-type': 'application/octet-stream', ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    r.on('error', reject);
    r.end(body ?? undefined);
  });
}
const q = (s: string) => encodeURIComponent(s);
const up = (folder: string, name: string) => `/api/fs/upload?dir=${q(folder)}&name=${q(name)}`;
const json = (r: Res) => JSON.parse(r.body.toString()) as FsUploaded & { error?: string; code?: string };
const leftovers = (d: string) => fs.readdirSync(d).filter((n) => n.includes('.upload-'));

describe('POST /api/fs/upload', () => {
  let app: FastifyInstance | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
  });
  const serve = async (limits: Partial<FileRouteLimits> = {}, logStream?: PassThrough) => {
    app = Fastify(logStream ? { logger: { level: 'info', stream: logStream } } : {});
    const logger = logStream ? app.log : undefined;
    registerFileRoutes(app, { browser, limits, ...(logger ? { logger } : {}) });
    await app.listen({ host: '127.0.0.1', port: 0 });
    return `127.0.0.1:${(app.server.address() as net.AddressInfo).port}`;
  };

  it('saves the exact bytes, 0644 (never executable), returns {name, path, bytes}; no temp file left', async () => {
    const base = await serve();
    const data = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7) & 255));
    const r = await post(base, up('~/proj', 'pic.jpg'), data);
    expect(r.status).toBe(201);
    expect(json(r)).toEqual({ kind: 'uploaded', name: 'pic.jpg', path: path.join(proj, 'pic.jpg'), bytes: data.length });
    expect(fs.readFileSync(path.join(proj, 'pic.jpg')).equals(data)).toBe(true);
    const mode = fs.statSync(path.join(proj, 'pic.jpg')).mode & 0o777;
    expect(mode & 0o111).toBe(0);
    expect(mode & ~0o644).toBe(0);
    expect(leftovers(proj)).toEqual([]);
    expect(r.headers['cache-control']).toBe('no-store');
    // Empty files and absolute folder paths work too; any content type is taken as raw bytes.
    const e = await post(base, up(proj, 'empty.txt'), null, { 'content-type': 'application/json' });
    expect(e.status).toBe(201);
    expect(fs.statSync(path.join(proj, 'empty.txt')).size).toBe(0);
    const j = await post(base, up(proj, 'data.json'), '{"not":"parsed"', { 'content-type': 'application/json' });
    expect(j.status).toBe(201);
    expect(fs.readFileSync(path.join(proj, 'data.json'), 'utf8')).toBe('{"not":"parsed"');
  });

  it('never overwrites: "a (1).txt", "a (2).txt"; folders, symlinks and dangling links count as taken', async () => {
    const base = await serve();
    expect(json(await post(base, up('~/proj', 'a.txt'), 'one')).name).toBe('a (1).txt');
    expect(json(await post(base, up('~/proj', 'a.txt'), 'two')).name).toBe('a (2).txt');
    expect(fs.readFileSync(path.join(proj, 'a.txt'), 'utf8')).toBe('original');
    fs.mkdirSync(path.join(proj, 'folder'));
    expect(json(await post(base, up('~/proj', 'folder'), 'f')).name).toBe('folder (1)');
    // A dangling link into the private folder: link() never follows it, so nothing appears there.
    fs.symlinkSync(path.join(cfg, 'planted'), path.join(proj, 'dang.txt'));
    expect(json(await post(base, up('~/proj', 'dang.txt'), 'x')).name).toBe('dang (1).txt');
    expect(fs.existsSync(path.join(cfg, 'planted'))).toBe(false);
    expect(leftovers(proj)).toEqual([]);
  });

  it('same-name uploads at once each get their own name, with their own bytes', async () => {
    const base = await serve({ uploadsPerDevice: 10, uploadsTotal: 10 });
    const bodies = Array.from({ length: 6 }, (_, i) => Buffer.alloc(200_000 + i, 65 + i));
    const rs = await Promise.all(bodies.map((b) => post(base, up('~/proj', 'same.bin'), b)));
    const names = rs.map((r) => json(r).name).sort();
    expect(names).toEqual(['same (1).bin', 'same (2).bin', 'same (3).bin', 'same (4).bin', 'same (5).bin', 'same.bin']);
    rs.forEach((r, i) => {
      expect(fs.readFileSync(path.join(proj, json(r).name)).equals(bodies[i] as Buffer)).toBe(true);
    });
    expect(leftovers(proj)).toEqual([]);
  });

  it('names are cleaned: traversal stays in the folder, control characters dropped, bad names 400', async () => {
    const base = await serve();
    const r = await post(base, up('~/proj', '../../escape.txt'), 'x');
    expect(json(r).path).toBe(path.join(proj, 'escape.txt'));
    expect(fs.existsSync(path.join(dir, 'escape.txt'))).toBe(false);
    expect(json(await post(base, up('~/proj', 'line\nbreak.txt'), 'x')).name).toBe('linebreak.txt');
    for (const bad of ['..', '.', '', '/']) expect((await post(base, up('~/proj', bad), 'x')).status, bad).toBe(400);
    expect((await post(base, `/api/fs/upload?dir=${q('~/proj')}`, 'x')).status).toBe(400);
    expect((await post(base, `/api/fs/upload?name=x`, 'x')).status).toBe(400);
  });

  it('refuses the secrets dir (any spelling, symlinks), /proc, files, missing and read-only folders', async () => {
    const base = await serve();
    fs.symlinkSync(cfg, path.join(proj, 'cfg-link'));
    fs.symlinkSync(path.join(home, '.config'), path.join(proj, 'parent-link'));
    for (const d of [
      cfg,
      '~/.config/herdr-mobile',
      '~/proj/../.config/herdr-mobile',
      '~/proj/cfg-link',
      '~/proj/parent-link/herdr-mobile',
    ]) {
      const r = await post(base, up(d, 'evil.txt'), 'x');
      expect(r.status, d).toBe(403);
      expect(json(r).code, d).toBe('private');
    }
    expect(fs.readdirSync(cfg)).toEqual(['token']);
    expect((await post(base, up('/proc', 'x'), 'x')).status).toBe(400);
    expect((await post(base, up('/dev', 'x'), 'x')).status).toBe(400);
    expect((await post(base, up('~/proj/a.txt', 'x'), 'x')).status).toBe(400);
    expect((await post(base, up('~/nope', 'x'), 'x')).status).toBe(404);
    // The parent of the secrets dir is fine, but a name equal to it is numbered, and a private file name skipped.
    expect(json(await post(base, up('~/.config', 'herdr-mobile'), 'x')).name).toBe('herdr-mobile (1)');
    expect(json(await post(base, up(path.dirname(diag), 'diag.jsonl'), 'x')).name).toBe('diag (1).jsonl');
    expect(fs.existsSync(diag)).toBe(false);
    // A symlinked folder elsewhere (not private) is written at its real place.
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    fs.symlinkSync(other, path.join(proj, 'other-link'));
    expect(json(await post(base, up('~/proj/other-link', 'o.txt'), 'x')).path).toBe(path.join(other, 'o.txt'));
    if (process.getuid?.() !== 0) {
      fs.mkdirSync(path.join(proj, 'ro'));
      fs.chmodSync(path.join(proj, 'ro'), 0o555);
      const r = await post(base, up('~/proj/ro', 'x'), 'x');
      expect(r.status).toBe(403);
      expect(json(r).code).toBe('denied');
    }
  });

  it('a client that goes away mid-upload leaves no temp file and frees its slot', async () => {
    const base = await serve({ uploadsPerDevice: 1 });
    const [host, port] = base.split(':');
    const req = http.request({
      host,
      port: Number(port),
      path: up('~/proj', 'big.bin'),
      method: 'POST',
      headers: { 'content-length': '50000000' },
    });
    req.on('error', () => {});
    req.write(Buffer.alloc(1024 * 1024, 1));
    await until(() => leftovers(proj).length === 1, 3000);
    expect((await post(base, up('~/proj', 'second.txt'), 'x')).status).toBe(429);
    req.destroy();
    await until(() => leftovers(proj).length === 0, 3000);
    expect(fs.existsSync(path.join(proj, 'big.bin'))).toBe(false);
    let after = 0;
    for (let i = 0; i < 100 && after !== 201; i++) {
      await sleep(20);
      after = (await post(base, up('~/proj', 'second.txt'), 'x')).status;
    }
    expect(after).toBe(201);
  });

  it('an upload that goes quiet is dropped after the idle time, temp file removed', async () => {
    const base = await serve({ uploadIdleMs: 300 });
    const [host, port] = base.split(':');
    const req = http.request({
      host,
      port: Number(port),
      path: up('~/proj', 'stall.bin'),
      method: 'POST',
      headers: { 'content-length': '100000' },
    });
    const failed = new Promise((r) => {
      req.on('error', r);
      req.on('response', r);
    });
    req.write(Buffer.alloc(1000));
    await until(() => leftovers(proj).length === 1, 3000);
    await failed;
    await until(() => leftovers(proj).length === 0, 3000);
    expect(fs.existsSync(path.join(proj, 'stall.bin'))).toBe(false);
  });

  it('streams a 200 MB body to disk with bounded memory', async () => {
    const base = await serve();
    const [host, port] = base.split(':');
    const total = 200 * 1024 * 1024;
    const chunk = Buffer.alloc(256 * 1024);
    const sent = createHash('sha256');
    global.gc?.();
    const before = process.memoryUsage();
    let peak = 0;
    const sample = setInterval(() => {
      const m = process.memoryUsage();
      peak = Math.max(peak, m.rss - before.rss, m.arrayBuffers - before.arrayBuffers);
    }, 20);
    const res = await new Promise<Res>((resolve, reject) => {
      const req = http.request(
        { host, port: Number(port), path: up('~/proj', 'big.bin'), method: 'POST', headers: { 'content-length': String(total) } },
        (r) => {
          const parts: Buffer[] = [];
          r.on('data', (c: Buffer) => parts.push(c));
          r.on('end', () => resolve({ status: r.statusCode ?? 0, headers: r.headers, body: Buffer.concat(parts) }));
        },
      );
      req.on('error', reject);
      let i = 0;
      const pump = () => {
        while (i * chunk.length < total) {
          chunk.writeUInt32LE(i, 0);
          sent.update(chunk);
          i++;
          // A fresh copy each time, as a phone's bytes would be: nothing shared with the server's buffers.
          if (!req.write(Buffer.from(chunk))) return void req.once('drain', pump);
        }
        req.end();
      };
      pump();
    });
    clearInterval(sample);
    expect(res.status).toBe(201);
    expect(json(res).bytes).toBe(total);
    const got = createHash('sha256');
    for await (const c of fs.createReadStream(path.join(proj, 'big.bin'))) got.update(c as Buffer);
    expect(got.digest('hex')).toBe(sent.digest('hex'));
    // Buffering the body would add 200 MB; streaming stays at a few buffers (plus GC slack).
    expect(peak).toBeLessThan(120 * 1024 * 1024);
  }, 60_000);

  it('logs folder, final name and bytes (never the content)', async () => {
    const stream = new PassThrough();
    let log = '';
    stream.on('data', (c: Buffer) => {
      log += c.toString();
    });
    const base = await serve({}, stream);
    await post(base, up('~/proj', 'a.txt'), 'very-secret-content');
    await sleep(50);
    expect(log).toContain('"msg":"file upload"');
    expect(log).toContain(`"dir":"${proj}"`);
    expect(log).toContain('"name":"a (1).txt"');
    expect(log).toContain('"bytes":19');
    expect(log).not.toContain('very-secret-content');
  });
});

describe('upload through the bridge', () => {
  it('401 without a session, 403 cross-site, 201 same-origin; slower than the request timeout still lands', async () => {
    const tb = await startBridge({
      home,
      configDir: cfg,
      diagFile: diag,
      limits: { requestTimeoutMs: 1000, headersTimeoutMs: 500, checkIntervalMs: 100 },
    });
    try {
      const p = up('~/proj', 'auth.txt');
      expect((await post(tb.base, p, 'x')).status).toBe(401);
      expect((await post(tb.base, p, 'x', { cookie: 'hm_session=nope' })).status).toBe(401);
      expect((await post(tb.base, p, 'x', { cookie: tb.cookie, 'sec-fetch-site': 'cross-site' })).status).toBe(403);
      expect((await post(tb.base, p, 'x', { cookie: tb.cookie, 'sec-fetch-site': 'same-site' })).status).toBe(403);
      expect((await post(tb.base, p, 'x', { cookie: tb.cookie, origin: 'http://evil.example' })).status).toBe(403);
      expect(fs.existsSync(path.join(proj, 'auth.txt'))).toBe(false);
      const host = tb.base;
      const ok = await post(tb.base, p, 'hello', { cookie: tb.cookie, origin: `http://${host}`, 'sec-fetch-site': 'same-origin' });
      expect(ok.status).toBe(201);
      expect(fs.readFileSync(path.join(proj, 'auth.txt'), 'utf8')).toBe('hello');
      const secret = await post(tb.base, up(cfg, 'x.txt'), 'x', { cookie: tb.cookie });
      expect(secret.status).toBe(403);

      // 2.5 s of slow bytes against a 1 s whole-request timeout: uploads are exempt (an idle timer instead).
      const [h, port] = tb.base.split(':');
      const slow = await new Promise<Res>((resolve, reject) => {
        const req = http.request(
          {
            host: h,
            port: Number(port),
            path: up('~/proj', 'slow.txt'),
            method: 'POST',
            headers: { cookie: tb.cookie, 'content-length': '6' },
          },
          (r) => {
            const parts: Buffer[] = [];
            r.on('data', (c: Buffer) => parts.push(c));
            r.on('end', () => resolve({ status: r.statusCode ?? 0, headers: r.headers, body: Buffer.concat(parts) }));
          },
        );
        req.on('error', reject);
        req.flushHeaders();
        let n = 0;
        const t = setInterval(() => {
          req.write('ab');
          if (++n === 3) {
            clearInterval(t);
            req.end();
          }
        }, 900);
      });
      expect(slow.status).toBe(201);
      expect(fs.readFileSync(path.join(proj, 'slow.txt'), 'utf8')).toBe('ababab');
    } finally {
      await tb.stop();
    }
  }, 20_000);
});
