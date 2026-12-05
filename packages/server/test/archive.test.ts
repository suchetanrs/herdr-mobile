import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArchiveStore, formatArchive, parseArchive } from '../src/archive/store.js';
import { startBridge } from './helpers/bridge.js';
import { rmDir, tmpDir, until } from './helpers/tmp.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmDir(d);
});
function fileIn(): string {
  const d = tmpDir('archive');
  dirs.push(d);
  return path.join(d, 'state', 'archived.json');
}
const read = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'));

describe('archive store', () => {
  it('parses only version 1 with string ids; anything else is empty', () => {
    expect(parseArchive(null).spaces.size).toBe(0);
    expect(parseArchive('{bad').agents.size).toBe(0);
    expect(parseArchive('{"version":2,"spaces":["a"]}').spaces.size).toBe(0);
    const s = parseArchive('{"version":1,"spaces":["a",3,"",null],"agents":"t1"}');
    expect([...s.spaces]).toEqual(['a']);
    expect(s.agents.size).toBe(0);
    expect(formatArchive(s)).toBe('{"version":1,"spaces":["a"],"agents":[]}\n');
  });

  it('writes atomically (temp + rename, 0600, no temp left) and serializes writes', async () => {
    const file = fileIn();
    let changes = 0;
    const st = new ArchiveStore({ file, onChange: () => changes++ });
    await Promise.all([st.set('space', 'sp1', true), st.set('agent', 't1', true), st.set('agent', 't2', true)]);
    expect(read(file)).toEqual({ version: 1, spaces: ['sp1'], agents: ['t1', 't2'] });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['archived.json']);
    expect(st.state.agents.has('t2')).toBe(true);
    expect(changes).toBe(3);
    await st.set('agent', 't1', false);
    expect(read(file).agents).toEqual(['t2']);
  });

  it('re-reads just before writing: a change another writer made meanwhile is kept', async () => {
    const file = fileIn();
    const st = new ArchiveStore({ file, onChange: () => {} });
    await st.set('space', 'sp1', true);
    // A mod (archive.py) archives an agent; the store hasn't noticed yet.
    fs.writeFileSync(file, formatArchive({ spaces: new Set(['sp1']), agents: new Set(['t9']) }));
    await st.set('space', 'sp2', true);
    expect(read(file)).toEqual({ version: 1, spaces: ['sp1', 'sp2'], agents: ['t9'] });
  });

  it('prunes this machine’s ids that are gone; keeps other machines’ and ones it can’t tell about', async () => {
    const file = fileIn();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      formatArchive({ spaces: new Set(['spGone', 'spHere', 'vps/spX']), agents: new Set(['tGone', 'tMaybe', 'vps/t7']) }),
    );
    const st = new ArchiveStore({ file, onChange: () => {} });
    await st.set('agent', 'tNew', true, (kind, id) => (id === 'tMaybe' ? null : kind === 'space' ? id === 'spHere' : false));
    expect(read(file)).toEqual({ version: 1, spaces: ['spHere', 'vps/spX'], agents: ['tMaybe', 'tNew', 'vps/t7'] });
    // Without `knows` (the core away), nothing is pruned.
    await st.set('agent', 'tOther', true);
    expect(read(file).agents).toEqual(['tMaybe', 'tNew', 'tOther', 'vps/t7']);
  });

  it('notices the file changing (watch or poll) and calls onChange once per real change', async () => {
    const file = fileIn();
    let changes = 0;
    const st = new ArchiveStore({ file, onChange: () => changes++, pollMs: 100 });
    await st.start();
    try {
      expect(changes).toBe(0);
      const tmp = `${file}.x`;
      fs.writeFileSync(tmp, formatArchive({ spaces: new Set(['sp1']), agents: new Set() }));
      fs.renameSync(tmp, file);
      await until(() => st.state.spaces.has('sp1'));
      expect(changes).toBe(1);
      fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, agents: [], spaces: ['sp1'] })}\n`); // same ids, other text
      fs.renameSync(tmp, file);
      // Half-written (no rename): ignored until it is whole.
      fs.writeFileSync(file, '{"version":1,"spa');
      await new Promise((r) => setTimeout(r, 250));
      expect(st.state.spaces.has('sp1')).toBe(true);
      await new Promise((r) => setTimeout(r, 250));
      expect(changes).toBe(1);
      fs.rmSync(file);
      await until(() => st.state.spaces.size === 0);
      expect(changes).toBe(2);
    } finally {
      st.stop();
    }
  });
});

function post(base: string, body: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const [host, port] = base.split(':');
    const r = http.request({ host, port: Number(port), path: '/api/archive', method: 'POST', headers }, (res) => {
      let b = '';
      res.on('data', (c: Buffer) => {
        b += c.toString();
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
    });
    r.on('error', reject);
    r.end(body);
  });
}
const json = { 'content-type': 'application/json' };

describe('POST /api/archive', () => {
  it('session + cross-site guard; validates; archives and restores; the world shows it', async () => {
    const file = fileIn();
    const tb = await startBridge({ archiveFile: file });
    const req = (b: unknown, h: Record<string, string> = {}) => post(tb.base, JSON.stringify(b), { ...json, cookie: tb.cookie, ...h });
    try {
      const body = { kind: 'space', id: 'spA', archived: true };
      expect((await post(tb.base, JSON.stringify(body), json)).status).toBe(401);
      expect((await req(body, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
      expect((await req(body, { origin: 'http://evil.example' })).status).toBe(403);
      expect((await post(tb.base, JSON.stringify(body), { cookie: tb.cookie, 'content-type': 'text/plain' })).status).toBe(415);
      expect((await req({ kind: 'tab', id: 'spA', archived: true })).status).toBe(400);
      expect((await req({ kind: 'space', id: 'spA', archived: 'yes' })).status).toBe(400);
      expect((await req({ kind: 'space', id: 'spNope', archived: true })).status).toBe(404);
      expect((await req({ kind: 'agent', id: 'toString', archived: true })).status).toBe(404);
      expect(fs.existsSync(file)).toBe(false);

      const ok = await req(body);
      expect(ok.status).toBe(200);
      expect(ok.headers['cache-control']).toBe('no-store');
      expect(JSON.parse(ok.body)).toEqual({ ok: true });
      expect(read(file)).toEqual({ version: 1, spaces: ['spA'], agents: [] });
      await until(() => tb.bridge.store.world.spaces.spA?.archived === true);
      expect(tb.bridge.store.world.spaces.spB?.archived).toBeUndefined();

      expect((await req({ kind: 'agent', id: 't4', archived: true })).status).toBe(200);
      await until(() => tb.bridge.store.world.terminals.t4?.archived === true);
      expect((await req({ kind: 'space', id: 'spA', archived: false })).status).toBe(200);
      await until(() => tb.bridge.store.world.spaces.spA?.archived === undefined);
      expect(read(file)).toEqual({ version: 1, spaces: [], agents: ['t4'] });
    } finally {
      await tb.stop();
    }
  });

  it('a desktop mod’s write to the file shows in the world; a gone local id is pruned on the next write', async () => {
    const file = fileIn();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, formatArchive({ spaces: new Set(['spOld']), agents: new Set(['t1']) }));
    const tb = await startBridge({ archiveFile: file });
    try {
      await until(() => tb.bridge.store.world.terminals.t1?.archived === true);
      const tmp = `${file}.mod`;
      fs.writeFileSync(tmp, formatArchive({ spaces: new Set(['spOld', 'spB']), agents: new Set(['t1']) }));
      fs.renameSync(tmp, file);
      await until(() => tb.bridge.store.world.spaces.spB?.archived === true, 5000);
      expect(
        (await post(tb.base, JSON.stringify({ kind: 'agent', id: 't2', archived: true }), { ...json, cookie: tb.cookie })).status,
      ).toBe(200);
      expect(read(file)).toEqual({ version: 1, spaces: ['spB'], agents: ['t1', 't2'] });
    } finally {
      await tb.stop();
    }
  });

  it('rate-limited per device; off without a file', async () => {
    const tb = await startBridge({ archiveFile: fileIn() });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 61; i++)
        codes.push(
          (await post(tb.base, JSON.stringify({ kind: 'agent', id: 't1', archived: i % 2 === 0 }), { ...json, cookie: tb.cookie })).status,
        );
      expect(codes.slice(0, 60).every((c) => c === 200)).toBe(true);
      expect(codes[60]).toBe(429);
    } finally {
      await tb.stop();
    }
    const off = await startBridge();
    try {
      expect((await post(off.base, '{}', { ...json, cookie: off.cookie })).status).toBe(404);
      expect(off.bridge.store.world.spaces.spA?.archived).toBeUndefined();
    } finally {
      await off.stop();
    }
  });
});
