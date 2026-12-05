import http from 'node:http';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { ScreenRefused } from '../src/screen/adapter.js';
import { FakeScreenAdapter } from '../src/screen/fake.js';
import {
  isOwnGraphical,
  LogindScreenAdapter,
  parseProps,
  parseSessionList,
  pickSession,
  type Runner,
  sessionKind,
} from '../src/screen/logind.js';
import { ScreenMonitor } from '../src/screen/monitor.js';
import { WindowLimiter } from '../src/transport/files.js';
import { registerScreenRoutes } from '../src/transport/screen.js';
import { startBridge, type TestBridge } from './helpers/bridge.js';
import { until } from './helpers/tmp.js';

// `loginctl list-sessions --no-legend` (systemd 255): the user's GNOME session, an ssh login, root's, another user's.
const LIST = `      3 1000 me    seat0 tty2 active  yes 2min ago
     12 1000 me    -     pts/3 active no  -
      c1  0 root  -     -    closing no -
      7 1001 guest seat0 tty3 online  no  -
`;
const show = (p: Record<string, string>) =>
  `${Object.entries(p)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')}\n`;
const SESSIONS: Record<string, Record<string, string>> = {
  '3': {
    Id: '3',
    User: '1000',
    Type: 'wayland',
    Class: 'user',
    Remote: 'no',
    Seat: 'seat0',
    Active: 'yes',
    State: 'active',
    LockedHint: 'yes',
  },
  '12': { Id: '12', User: '1000', Type: 'tty', Class: 'user', Remote: 'yes', Seat: '', Active: 'no', State: 'active', LockedHint: 'no' },
  c1: {
    Id: 'c1',
    User: '0',
    Type: 'unspecified',
    Class: 'manager',
    Remote: 'no',
    Seat: '',
    Active: 'no',
    State: 'closing',
    LockedHint: 'no',
  },
  '7': { Id: '7', User: '1001', Type: 'x11', Class: 'user', Remote: 'no', Seat: 'seat0', Active: 'no', State: 'online', LockedHint: 'no' },
};

function fakeLoginctl(sessions = SESSIONS) {
  const calls: string[][] = [];
  const run: Runner = async (file, args) => {
    calls.push([file, ...args]);
    if (args[0] === 'list-sessions') return LIST;
    if (args[0] === 'show-session') {
      const p = sessions[args[1] as string];
      if (!p) throw new Error('loginctl show-session failed: no such session');
      return show(p);
    }
    return '';
  };
  return { run, calls };
}

describe('logind session discovery', () => {
  it('parses the session list and properties', () => {
    expect(parseSessionList(LIST)).toEqual([
      { id: '3', uid: 1000 },
      { id: '12', uid: 1000 },
      { id: 'c1', uid: 0 },
      { id: '7', uid: 1001 },
    ]);
    expect(parseSessionList('No sessions.\n\n')).toEqual([]);
    expect(parseProps('Id=3\nLockedHint=yes\nSeat=\n')).toEqual({ Id: '3', LockedHint: 'yes', Seat: '' });
  });

  it("picks the user's local graphical session, preferring the active one", () => {
    const all = Object.values(SESSIONS);
    expect(pickSession(all, 1000)).toEqual({ id: '3', locked: true, remote: false });
    expect(pickSession(all, 1001)).toEqual({ id: '7', locked: false, remote: false });
    expect(pickSession(all, 0)).toBeNull();
    expect(pickSession([SESSIONS['12'] as Record<string, string>], 1000)).toBeNull();
    const second = { ...SESSIONS['3'], Id: '9', Active: 'no', State: 'online', LockedHint: 'no' };
    expect(pickSession([second, SESSIONS['3'] as Record<string, string>], 1000)).toEqual({ id: '3', locked: true, remote: false });
    expect(pickSession([second], 1000)).toEqual({ id: '9', locked: false, remote: false });
    expect(isOwnGraphical({ ...SESSIONS['3'], Remote: 'yes', State: 'closing' }, 1000)).toBe(false);
    expect(isOwnGraphical({ ...SESSIONS['3'], Class: 'greeter' }, 1000)).toBe(false);
  });

  it("reads only the user's own sessions", async () => {
    const { run, calls } = fakeLoginctl();
    const a = new LogindScreenAdapter({ uid: 1000, run });
    expect(await a.read()).toEqual({ id: '3', locked: true, remote: false });
    const shown = calls.filter((c) => c[1] === 'show-session').map((c) => c[2]);
    expect(shown.sort()).toEqual(['12', '3']);
  });

  it('locks and unlocks exactly that session, without asking for a password', async () => {
    const { run, calls } = fakeLoginctl();
    const a = new LogindScreenAdapter({ uid: 1000, run });
    await a.act('lock', '3');
    await a.act('unlock', '3');
    const acts = calls.filter((c) => c[1] === '--no-ask-password');
    expect(acts).toEqual([
      ['loginctl', '--no-ask-password', 'lock-session', '3'],
      ['loginctl', '--no-ask-password', 'unlock-session', '3'],
    ]);
  });

  it("refuses other users' sessions, non-graphical ones and odd ids", async () => {
    const { run, calls } = fakeLoginctl();
    const a = new LogindScreenAdapter({ uid: 1000, run });
    await expect(a.act('unlock', '7')).rejects.toBeInstanceOf(ScreenRefused);
    await expect(a.act('lock', '12')).rejects.toBeInstanceOf(ScreenRefused);
    await expect(a.act('unlock', 'c1')).rejects.toBeInstanceOf(ScreenRefused);
    await expect(a.act('unlock', '3 7')).rejects.toBeInstanceOf(ScreenRefused);
    await expect(a.act('unlock', '--all')).rejects.toBeInstanceOf(ScreenRefused);
    await expect(a.act('lock', '99')).rejects.toThrow('no such session');
    expect(calls.some((c) => c.includes('lock-session') || c.includes('unlock-session'))).toBe(false);
  });
});

// GNOME Remote Login (RDP, gnome-remote-desktop 46): the user's seatless remote session and GDM's greeter on seat0.
const REMOTE: Record<string, string> = {
  Id: '49',
  User: '1000',
  Type: 'wayland',
  Class: 'user',
  Remote: 'yes',
  Seat: '',
  Active: 'yes',
  State: 'active',
  LockedHint: 'no',
};
const GREETER: Record<string, string> = {
  Id: 'c7',
  User: '120',
  Type: 'wayland',
  Class: 'greeter',
  Remote: 'no',
  Seat: 'seat0',
  Active: 'yes',
  State: 'active',
  LockedHint: 'no',
};
const LOCAL = SESSIONS['3'] as Record<string, string>;

describe('session selection: local seat first, else remote', () => {
  it('local only', () => {
    expect(pickSession([LOCAL, GREETER], 1000)).toEqual({ id: '3', locked: true, remote: false });
  });
  it('remote only (RDP login while seat0 shows the greeter)', () => {
    expect(pickSession([GREETER, REMOTE], 1000)).toEqual({ id: '49', locked: false, remote: true });
    expect(pickSession([{ ...REMOTE, Active: 'no', State: 'online' }], 1000)).toEqual({ id: '49', locked: false, remote: true });
  });
  it('both: the local one', () => {
    expect(pickSession([REMOTE, LOCAL], 1000)).toEqual({ id: '3', locked: true, remote: false });
    expect(pickSession([REMOTE, { ...LOCAL, Active: 'no', State: 'online' }], 1000)?.id).toBe('3');
  });
  it('greeter only: none', () => {
    expect(pickSession([GREETER], 1000)).toBeNull();
    expect(pickSession([GREETER], 120)).toBeNull();
  });
  it("another user's sessions are ignored, and so are remote ones that are closing or not graphical", () => {
    expect(
      pickSession(
        [
          { ...REMOTE, User: '1001' },
          { ...LOCAL, User: '1001' },
        ],
        1000,
      ),
    ).toBeNull();
    expect(pickSession([{ ...REMOTE, State: 'closing' }], 1000)).toBeNull();
    expect(pickSession([{ ...REMOTE, Type: 'tty' }], 1000)).toBeNull();
    expect(pickSession([{ ...REMOTE, Class: 'greeter' }], 1000)).toBeNull();
    expect(sessionKind(REMOTE, 1000)).toBe('remote');
    expect(sessionKind(LOCAL, 1000)).toBe('local');
    expect(sessionKind({ ...LOCAL, Seat: '' }, 1000)).toBeNull();
  });
  it('reads, locks and unlocks the remote session alone; still refuses the greeter', async () => {
    const list = '     49 1000 me    -     -    active no  -\n     c7  120 gdm   seat0 tty1 active yes 6h ago\n';
    const calls: string[][] = [];
    const run: Runner = async (file, args) => {
      calls.push([file, ...args]);
      if (args[0] === 'list-sessions') return list;
      if (args[0] === 'show-session') return show(args[1] === '49' ? REMOTE : GREETER);
      return '';
    };
    const a = new LogindScreenAdapter({ uid: 1000, run });
    expect(await a.read()).toEqual({ id: '49', locked: false, remote: true });
    expect(calls.filter((c) => c[1] === 'show-session').map((c) => c[2])).toEqual(['49']);
    await a.act('lock', '49');
    await expect(a.act('unlock', 'c7')).rejects.toBeInstanceOf(ScreenRefused);
    expect(calls.filter((c) => c[1] === '--no-ask-password')).toEqual([['loginctl', '--no-ask-password', 'lock-session', '49']]);
  });
});

describe('ScreenMonitor', () => {
  const monitors: ScreenMonitor[] = [];
  afterEach(() => {
    for (const m of monitors.splice(0)) m.stop();
  });
  function setup(adapter = new FakeScreenAdapter()) {
    const logs: string[] = [];
    let changes = 0;
    const logger = {
      debug() {},
      info: (_o: unknown, m?: string) => logs.push(`info ${m}`),
      warn: (_o: unknown, m?: string) => logs.push(`warn ${m}`),
      error() {},
    };
    const m = new ScreenMonitor({ adapter, onChange: () => changes++, logger, pollMs: 20, watchedPollMs: 50 });
    monitors.push(m);
    return { m, adapter, logs, changes: () => changes };
  }

  it('follows the lock live, and is null without a session', async () => {
    const { m, adapter, changes } = setup();
    m.start();
    await until(() => m.state !== null);
    expect(m.state).toEqual({ locked: false, remote: false });
    adapter.set({ id: 'fake', locked: true, remote: false });
    await until(() => m.state?.locked === true);
    adapter.set({ id: 'r', locked: true, remote: true });
    await until(() => m.state?.remote === true);
    await until(() => m.state?.locked === true);
    adapter.set(null);
    await until(() => m.state === null);
    expect(changes()).toBe(4);
  });

  it('polls when there is no watch, and hides the indicator when logind fails', async () => {
    let locked = false;
    let fail = false;
    const adapter = {
      read: async () => {
        if (fail) throw new Error('no logind');
        return { id: '3', locked, remote: false };
      },
      act: async () => {},
    };
    const { m, logs } = setup(adapter as unknown as FakeScreenAdapter);
    m.start();
    await until(() => m.state?.locked === false);
    locked = true;
    await until(() => m.state?.locked === true);
    fail = true;
    await until(() => m.state === null);
    expect(logs.filter((l) => l.includes('logind unavailable'))).toHaveLength(1);
  });

  it('routes lock/unlock to the session it found and logs who asked', async () => {
    const { m, adapter, logs } = setup();
    m.start();
    expect(await m.act('lock', 'iPhone · Safari')).toEqual({ locked: true });
    expect(await m.act('unlock', 'Android · Chrome')).toEqual({ locked: false });
    expect(adapter.actions).toEqual([
      { action: 'lock', sessionId: 'fake' },
      { action: 'unlock', sessionId: 'fake' },
    ]);
    expect(logs).toContain('info screen locked from iPhone · Safari');
    expect(logs).toContain('info screen unlocked from Android · Chrome');
  });

  it('answers 404 without a session, 403 when refused, 502 when loginctl fails', async () => {
    const none = setup(new FakeScreenAdapter(null));
    await expect(none.m.act('lock', 'x')).rejects.toMatchObject({ status: 404 });
    const refused = new FakeScreenAdapter();
    refused.read = async () => ({ id: 'other', locked: true, remote: false });
    await expect(setup(refused).m.act('unlock', 'x')).rejects.toMatchObject({ status: 403 });
    expect(refused.actions).toEqual([]);
    const broken = setup(new FakeScreenAdapter({ id: 'fake', locked: false, remote: false }, new Error('Access denied')));
    await expect(broken.m.act('lock', 'x')).rejects.toMatchObject({ status: 502, message: "Couldn't lock the screen" });
    expect(broken.logs.some((l) => l === 'warn screen lock failed')).toBe(true);
  });
});

describe('POST /api/screen/:action', () => {
  async function app(limit = 10) {
    const adapter = new FakeScreenAdapter();
    const monitor = new ScreenMonitor({ adapter, onChange: () => {} });
    const a = Fastify();
    registerScreenRoutes(a, { monitor, limiter: new WindowLimiter(limit, 60_000) });
    await a.ready();
    const post = (action: string, type = 'application/json') =>
      a.inject({ method: 'POST', url: `/api/screen/${action}`, payload: '{}', headers: { 'content-type': type } });
    return { a, adapter, post };
  }

  it('locks and unlocks, wants JSON, 404s anything else', async () => {
    const { adapter, post } = await app();
    const r = await post('lock');
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.json()).toEqual({ ok: true, locked: true });
    expect((await post('unlock')).json()).toEqual({ ok: true, locked: false });
    expect((await post('unlock', 'text/plain')).statusCode).toBe(415);
    expect((await post('toggle')).statusCode).toBe(404);
    expect(adapter.actions.map((x) => x.action)).toEqual(['lock', 'unlock']);
  });

  it('rate-limits', async () => {
    const { adapter, post } = await app(3);
    for (let i = 0; i < 3; i++) expect((await post('lock')).statusCode).toBe(200);
    const r = await post('unlock');
    expect(r.statusCode).toBe(429);
    expect(adapter.actions).toHaveLength(3);
  });
});

describe('screen lock in the bridge', () => {
  let b: TestBridge | null = null;
  afterEach(async () => {
    await b?.stop();
    b = null;
  });

  const request = (base: string, method: string, url: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const [host, port] = base.split(':');
      const req = http.request({ host, port: Number(port), method, path: url, headers }, (res) => {
        let data = '';
        res.on('data', (c) => {
          data += c;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      });
      req.on('error', reject);
      req.end(body);
    });

  it('puts the state in the world, acts for a signed-in device, refuses others', async () => {
    const adapter = new FakeScreenAdapter();
    b = await startBridge({ screen: adapter });
    const { base, cookie, bridge } = b;
    await until(() => bridge.store.world.screen?.locked === false);
    const json = { 'content-type': 'application/json', 'content-length': '2' };
    expect((await request(base, 'POST', '/api/screen/lock', json, '{}')).status).toBe(401);
    expect((await request(base, 'POST', '/api/screen/unlock', { ...json, cookie, origin: 'http://evil.example' }, '{}')).status).toBe(403);
    expect((await request(base, 'POST', '/api/screen/unlock', { ...json, cookie, 'sec-fetch-site': 'cross-site' }, '{}')).status).toBe(403);
    expect(adapter.actions).toEqual([]);
    const ok = await request(base, 'POST', '/api/screen/lock', { ...json, cookie }, '{}');
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ ok: true, locked: true });
    await until(() => bridge.store.world.screen?.locked === true);
    const world = JSON.parse((await request(base, 'GET', '/api/world', { cookie })).body);
    expect(world.screen ?? world.world?.screen).toEqual({ locked: true, remote: false });
  });

  it('has no screen and no routes when off', async () => {
    b = await startBridge();
    expect(b.bridge.store.world.screen ?? null).toBeNull();
    const r = await request(
      b.base,
      'POST',
      '/api/screen/lock',
      { 'content-type': 'application/json', 'content-length': '2', cookie: b.cookie },
      '{}',
    );
    expect(r.status).toBe(404);
  });
});
