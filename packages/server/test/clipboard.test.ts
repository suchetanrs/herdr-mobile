import http from 'node:http';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { type ClipboardRun, NO_TEXT, RunError, spawnRun, XclipReader } from '../src/clipboard/clipboard.js';
import { startBridge } from './helpers/bridge.js';

interface Call {
  file: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  maxBytes: number;
}

/** A fake exec: `answer` gets the xclip target (TARGETS, default, UTF8_STRING) or 'systemctl'. */
function fakeRun(answer: (what: string, maxBytes: number) => Buffer | Error | Promise<Buffer>): { run: ClipboardRun; calls: Call[] } {
  const calls: Call[] = [];
  const run: ClipboardRun = async (file, args, { env, maxBytes }) => {
    calls.push({ file, args, env, maxBytes });
    const t = args.indexOf('-t');
    const what = file === 'systemctl' ? 'systemctl' : t >= 0 ? (args[t + 1] as string) : 'default';
    const got = await answer(what, maxBytes);
    if (got instanceof Error) throw got;
    if (got.length > maxBytes) return { stdout: got.subarray(0, maxBytes), truncated: true };
    return { stdout: got, truncated: false };
  };
  return { run, calls };
}

const X = { DISPLAY: ':0', XAUTHORITY: '/run/user/1000/xauth' };
const notAvailable = (t: string) => new RunError('failed', `Error: target ${t} not available\n`);

describe('XclipReader', () => {
  it('returns the text and its byte count', async () => {
    const { run, calls } = fakeRun((w) => Buffer.from(w === 'TARGETS' ? 'TARGETS\nUTF8_STRING\n' : 'héllo\nworld'));
    expect(await new XclipReader({ run, env: X }).read()).toEqual({ text: 'héllo\nworld', bytes: 12 });
    expect(calls.map((c) => [c.file, ...c.args].join(' '))).toEqual([
      'xclip -selection clipboard -t TARGETS -o',
      'xclip -selection clipboard -o',
    ]);
    expect(calls[1]?.env.DISPLAY).toBe(':0');
    expect(calls[1]?.env.XAUTHORITY).toBe('/run/user/1000/xauth');
  });

  it('takes DISPLAY/XAUTHORITY from systemd when the bridge has none', async () => {
    const { run, calls } = fakeRun((w) =>
      w === 'systemctl'
        ? Buffer.from('HOME=/home/me\nDISPLAY=:1\nXAUTHORITY=/run/user/1000/.mutter-Xwaylandauth.ABC\n')
        : Buffer.from(w === 'TARGETS' ? 'UTF8_STRING' : 'hi'),
    );
    expect(await new XclipReader({ run, env: { PATH: '/usr/bin' } }).read()).toEqual({ text: 'hi', bytes: 2 });
    expect(calls[0]?.args).toEqual(['--user', 'show-environment']);
    expect(calls[1]?.env).toMatchObject({ PATH: '/usr/bin', DISPLAY: ':1', XAUTHORITY: '/run/user/1000/.mutter-Xwaylandauth.ABC' });
    // No display anywhere: a clear error, xclip never runs.
    const none = fakeRun((w) => (w === 'systemctl' ? Buffer.from('HOME=/home/me\n') : Buffer.from('x')));
    await expect(new XclipReader({ run: none.run, env: {} }).read()).rejects.toThrow(/no DISPLAY/);
    expect(none.calls.map((c) => c.file)).toEqual(['systemctl']);
  });

  it('empty: no clipboard owner, or nothing in it', async () => {
    const { run, calls } = fakeRun((w) => notAvailable(w === 'default' ? 'STRING' : w));
    expect(await new XclipReader({ run, env: X }).read()).toEqual({ empty: true });
    // Falls back to -t UTF8_STRING before saying empty.
    expect(calls.map((c) => c.args.join(' '))).toEqual([
      '-selection clipboard -t TARGETS -o',
      '-selection clipboard -o',
      '-selection clipboard -t UTF8_STRING -o',
    ]);
    const blank = fakeRun((w) => Buffer.from(w === 'TARGETS' ? 'UTF8_STRING' : ''));
    expect(await new XclipReader({ run: blank.run, env: X }).read()).toEqual({ empty: true });
  });

  it('falls back to -t UTF8_STRING when the plain read fails', async () => {
    const { run } = fakeRun((w) =>
      w === 'TARGETS' ? Buffer.from('UTF8_STRING') : w === 'default' ? notAvailable('STRING') : Buffer.from('ok'),
    );
    expect(await new XclipReader({ run, env: X }).read()).toEqual({ text: 'ok', bytes: 2 });
  });

  it('non-text: TARGETS without a text type says so and never reads the data', async () => {
    const { run, calls } = fakeRun((w) => (w === 'TARGETS' ? Buffer.from('TARGETS\nimage/png\ntext/uri-list-not\n') : Buffer.from('PNG')));
    expect(await new XclipReader({ run, env: X }).read()).toEqual({ error: NO_TEXT });
    expect(calls).toHaveLength(1);
    // text/plain;charset=utf-8 counts as text.
    const t = fakeRun((w) => Buffer.from(w === 'TARGETS' ? 'text/plain;charset=utf-8' : 'a'));
    expect(await new XclipReader({ run: t.run, env: X }).read()).toEqual({ text: 'a', bytes: 1 });
  });

  it('timeout, not installed and no display are errors (503 upstream)', async () => {
    const slow = fakeRun(() => new RunError('timeout'));
    await expect(new XclipReader({ run: slow.run, env: X }).read()).rejects.toThrow('took too long');
    expect(slow.calls).toHaveLength(1);
    const missing = fakeRun(() => new RunError('missing'));
    await expect(new XclipReader({ run: missing.run, env: X }).read()).rejects.toThrow('xclip isn’t installed');
    const nodisp = fakeRun(() => new RunError('failed', "Error: Can't open display: :0\n"));
    await expect(new XclipReader({ run: nodisp.run, env: X }).read()).rejects.toThrow('Can’t open the laptop’s display');
  });

  it('truncates at maxBytes without splitting a character', async () => {
    const big = `${'a'.repeat(9)}é${'b'.repeat(50)}`; // é = 2 bytes at offsets 9-10
    const { run, calls } = fakeRun((w) => Buffer.from(w === 'TARGETS' ? 'UTF8_STRING' : big));
    expect(await new XclipReader({ run, env: X, maxBytes: 10 }).read()).toEqual({ text: 'a'.repeat(9), bytes: 9, truncated: true });
    expect(calls[1]?.maxBytes).toBe(10);
    expect(await new XclipReader({ run, env: X, maxBytes: 11 }).read()).toEqual({ text: `${'a'.repeat(9)}é`, bytes: 11, truncated: true });
  });

  it('the real runner: cuts stdout and kills; times out; missing program', async () => {
    const cut = await spawnRun('head', ['-c', '100000', '/dev/zero'], { env: process.env, timeoutMs: 3000, maxBytes: 1000 });
    expect(cut).toMatchObject({ truncated: true });
    expect(cut.stdout.length).toBe(1000);
    await expect(spawnRun('sleep', ['5'], { env: process.env, timeoutMs: 100, maxBytes: 10 })).rejects.toMatchObject({ kind: 'timeout' });
    await expect(spawnRun('hm-no-such-program', [], { env: process.env, timeoutMs: 1000, maxBytes: 10 })).rejects.toMatchObject({
      kind: 'missing',
    });
    await expect(
      spawnRun('sh', ['-c', 'echo nope >&2; exit 1'], { env: process.env, timeoutMs: 1000, maxBytes: 10 }),
    ).rejects.toMatchObject({
      kind: 'failed',
      stderr: 'nope\n',
    });
  });
});

function get(base: string, p: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const [host, port] = base.split(':');
    const r = http.request({ host, port: Number(port), path: p, headers }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => {
        body += c.toString();
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    r.on('error', reject);
    r.end();
  });
}

describe('GET /api/clipboard', () => {
  it('behind the session and the cross-site guard; no-store; logs the byte count, never the text', async () => {
    const stream = new PassThrough();
    let log = '';
    stream.on('data', (c: Buffer) => {
      log += c.toString();
    });
    let answer: () => Promise<{ text: string; bytes: number } | { empty: true }> = async () => ({ text: 'SECRET-CLIP', bytes: 11 });
    const tb = await startBridge({ clipboard: { read: () => answer() }, logLevel: 'debug', logStream: stream });
    try {
      expect((await get(tb.base, '/api/clipboard')).status).toBe(401);
      expect((await get(tb.base, '/api/clipboard', { cookie: tb.cookie, 'sec-fetch-site': 'cross-site' })).status).toBe(403);
      expect((await get(tb.base, '/api/clipboard', { cookie: tb.cookie, origin: 'http://evil.example' })).status).toBe(403);
      const ok = await get(tb.base, '/api/clipboard', { cookie: tb.cookie, 'sec-fetch-site': 'same-origin' });
      expect(ok.status).toBe(200);
      expect(ok.headers['cache-control']).toBe('no-store');
      expect(JSON.parse(ok.body)).toEqual({ text: 'SECRET-CLIP', bytes: 11 });
      answer = async () => {
        throw new Error('boom');
      };
      const bad = await get(tb.base, '/api/clipboard', { cookie: tb.cookie });
      expect(bad.status).toBe(503);
      expect(JSON.parse(bad.body)).toEqual({ error: 'Couldn’t read the clipboard' });
      await new Promise((r) => setTimeout(r, 50));
      expect(log).toContain('"msg":"clipboard read"');
      expect(log).toContain('"bytes":11');
      expect(log).not.toContain('SECRET-CLIP');
    } finally {
      await tb.stop();
    }
  });

  it('rate-limited per device', async () => {
    const tb = await startBridge({ clipboard: { read: async () => ({ empty: true }) } });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 31; i++) codes.push((await get(tb.base, '/api/clipboard', { cookie: tb.cookie })).status);
      expect(codes.slice(0, 30).every((c) => c === 200)).toBe(true);
      expect(codes[30]).toBe(429);
    } finally {
      await tb.stop();
    }
  });
});
