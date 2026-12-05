import fs from 'node:fs';
import path from 'node:path';
import type { AttentionAlert } from '@herdr-mobile/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { AttentionEngine } from '../src/attention/engine.js';
import { limitAlert } from '../src/limits/alert.js';
import { isWorkingEntry, limitFromEntry, limitFromScreen, limitFromText, resetAt } from '../src/limits/detect.js';
import { type LimitAgent, type LimitEvent, LimitWatcher } from '../src/limits/watcher.js';
import { ntfyMessage } from '../src/notify/ntfy.js';
import { rmDir, tmpDir } from './helpers/tmp.js';

/** Synthetic entries shaped like Claude Code 2.1.332 writes them (scrubbed: no real ids, paths or names). */
function apiError(error: string, text: string, status: number | null = null) {
  return {
    type: 'assistant',
    uuid: 'u-1',
    sessionId: 's-1',
    version: '2.1.332',
    message: { id: 'm-1', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] },
    error,
    isApiErrorMessage: true,
    apiErrorStatus: status,
  };
}
const reply = (text = 'Done.') => ({
  type: 'assistant',
  uuid: 'u-2',
  message: { id: 'm-2', model: 'claude-opus-4-7', role: 'assistant', content: [{ type: 'text', text }] },
});
const user = (text: string) => ({ type: 'user', message: { role: 'user', content: text } });

const WEEKLY = apiError('rate_limit', "You've hit your weekly limit · resets Nov 28, 8:30pm (Asia/Kolkata)", 429);
const SESSION = apiError('rate_limit', "You've hit your session limit · resets 3pm (Asia/Kolkata)", 429);
const LOGOUT = apiError('authentication_failed', 'Login expired · Please run /login');

describe('limit detector', () => {
  it('reads the structured transcript fields', () => {
    expect(limitFromEntry(WEEKLY)).toEqual({ kind: 'weekly', resets: 'Nov 28, 8:30pm (Asia/Kolkata)' });
    expect(limitFromEntry(SESSION)).toEqual({ kind: 'session', resets: '3pm (Asia/Kolkata)' });
    expect(limitFromEntry(LOGOUT)).toEqual({ kind: 'logout', resets: null });
    expect(limitFromEntry(apiError('authentication_failed', 'OAuth token revoked · Please run /login'))?.kind).toBe('logout');
    expect(limitFromEntry(apiError('rate_limit', "You've hit your Opus limit · resets Dec 1, 9am"))?.kind).toBe('weekly');
  });

  it('ignores other errors, real replies and people talking about limits', () => {
    expect(limitFromEntry(apiError('server_error', "API Error: Can't reach the API server (EAI_AGAIN)"))).toBeNull();
    expect(
      limitFromEntry(apiError('authentication_failed', 'Please run /login · API Error: 403 Attention Required! | Cloudflare', 403)),
    ).toBeNull();
    expect(limitFromEntry(apiError('rate_limit', 'API Error: Rate limit reached'))).toBeNull();
    expect(limitFromEntry(apiError('rate_limit', "You've hit your monthly spend limit · /usage-credits to raise it"))).toBeNull();
    expect(limitFromEntry(reply("You've hit your weekly limit"))).toBeNull();
    expect(limitFromEntry(user("what happens when you've hit your session limit?"))).toBeNull();
    expect(isWorkingEntry(reply())).toBe(true);
    expect(isWorkingEntry(WEEKLY)).toBe(false);
    expect(isWorkingEntry(user('hi'))).toBe(false);
  });

  it('screen fallback: Claude lines only, the bottom-most', () => {
    const rows = [
      '> why did it stop? I think you hit your weekly limit',
      "  ⎿  You've hit your session limit · resets 3pm (Asia/Kolkata)",
      '',
      '──────────────',
      '>',
    ];
    expect(limitFromScreen(rows)?.hit).toEqual({ kind: 'session', resets: '3pm (Asia/Kolkata)' });
    expect(limitFromScreen(['  ⎿  Login expired · Please run /login'])?.hit.kind).toBe('logout');
    expect(limitFromScreen(['● The weekly limit resets on Monday.', 'Please note the usage limit reached text'])).toBeNull();
    expect(limitFromText('Claude usage limit reached. Your limit will reset at 3pm')?.kind).toBe('session');
  });

  it('reset times in local time', () => {
    const now = new Date(2026, 10, 28, 10, 0).getTime();
    expect(resetAt('3pm (Asia/Kolkata)', now)).toBe(new Date(2026, 10, 28, 15, 0).getTime());
    expect(resetAt('8:30am', now)).toBe(new Date(2026, 10, 29, 8, 30).getTime());
    expect(resetAt('Dec 1, 9am (X/Y)', now)).toBe(new Date(2026, 11, 1, 9, 0).getTime());
    expect(resetAt('Jan 2, 9am', new Date(2026, 11, 30).getTime())).toBe(new Date(2027, 0, 2, 9, 0).getTime());
    expect(resetAt('soon', now)).toBeNull();
    expect(resetAt(null, now)).toBeNull();
  });
});

describe('limit watcher', () => {
  let dir = '';
  afterEach(() => rmDir(dir));

  function setup(agents: LimitAgent[], now = () => Date.now()) {
    const events: LimitEvent[] = [];
    const w = new LimitWatcher({ agents: () => agents, onLimit: (e) => events.push(e), now });
    return { w, events };
  }
  const line = (o: unknown) => `${JSON.stringify(o)}\n`;

  it('never alerts on history from before the start, only on new entries', async () => {
    dir = tmpDir('limits');
    const f = path.join(dir, 'a.jsonl');
    fs.writeFileSync(f, line(user('go')) + line(WEEKLY));
    const { w, events } = setup([{ id: 't1', transcript: f, key: 'account:a|max' }]);
    await w.poll();
    await w.poll();
    expect(events).toEqual([]);
    fs.appendFileSync(f, line(SESSION));
    await w.poll();
    expect(events).toEqual([{ key: 'account:a|max', terminalId: 't1', hit: { kind: 'session', resets: '3pm (Asia/Kolkata)' } }]);
  });

  it('one alert per account while it lasts; again after an agent works', async () => {
    dir = tmpDir('limits');
    const files = ['a', 'b', 'c'].map((n) => path.join(dir, `${n}.jsonl`));
    for (const f of files) fs.writeFileSync(f, line(user('go')));
    const agents: LimitAgent[] = [
      { id: 't1', transcript: files[0] as string, key: 'account:a|max' },
      { id: 't2', transcript: files[1] as string, key: 'account:a|max' },
      { id: 't3', transcript: files[2] as string, key: 'account:b|pro' },
    ];
    const { w, events } = setup(agents);
    await w.poll();
    for (const f of files) fs.appendFileSync(f, line(WEEKLY));
    await w.poll();
    expect(events.map((e) => `${e.terminalId}:${e.key}:${e.hit.kind}`)).toEqual(['t1:account:a|max:weekly', 't3:account:b|pro:weekly']);
    // More agents on account a hit it again: still the same event.
    fs.appendFileSync(files[1] as string, line(WEEKLY));
    fs.appendFileSync(files[0] as string, line(WEEKLY));
    await w.poll();
    expect(events).toHaveLength(2);
    // A different kind on the same account is a new event.
    fs.appendFileSync(files[1] as string, line(LOGOUT));
    await w.poll();
    expect(events.map((e) => e.hit.kind)).toEqual(['weekly', 'weekly', 'logout']);
    // An agent on account a works again: a's limits are over; the next hit alerts again (b stays quiet).
    fs.appendFileSync(files[0] as string, line(reply()));
    await w.poll();
    fs.appendFileSync(files[1] as string, line(WEEKLY));
    fs.appendFileSync(files[2] as string, line(WEEKLY));
    await w.poll();
    expect(events.map((e) => `${e.terminalId}:${e.hit.kind}`)).toEqual(['t1:weekly', 't3:weekly', 't2:logout', 't2:weekly']);
  });

  it('clears when the reset time Claude gave passes', async () => {
    dir = tmpDir('limits');
    const f = path.join(dir, 'a.jsonl');
    fs.writeFileSync(f, '');
    let now = new Date(2026, 10, 28, 10, 0).getTime();
    const { w, events } = setup([{ id: 't1', transcript: f, key: 'k' }], () => now);
    await w.poll();
    fs.appendFileSync(f, line(SESSION));
    await w.poll();
    fs.appendFileSync(f, line(SESSION));
    await w.poll();
    expect(events).toHaveLength(1);
    now = new Date(2026, 10, 28, 15, 1).getTime();
    fs.appendFileSync(f, line(SESSION));
    await w.poll();
    expect(events).toHaveLength(2);
  });

  it('a session file made after the start is read from its beginning; older ones from their end', async () => {
    dir = tmpDir('limits');
    const old = path.join(dir, 'old.jsonl');
    fs.writeFileSync(old, line(WEEKLY));
    const agents: LimitAgent[] = [{ id: 't1', transcript: old, key: 'k1' }];
    const { w, events } = setup(agents);
    w.start();
    w.stop();
    await w.poll();
    const fresh = path.join(dir, 'fresh.jsonl');
    fs.writeFileSync(fresh, line(user('hi')) + line(LOGOUT));
    agents.push({ id: 't2', transcript: fresh, key: 'k2' });
    const old2 = path.join(dir, 'old.jsonl');
    agents.push({ id: 't3', transcript: old2, key: 'k3' });
    await w.poll();
    expect(events.map((e) => `${e.terminalId}:${e.hit.kind}`)).toEqual(['t2:logout']);
  });

  it('screen fallback only for agents without a transcript, and the same line once', async () => {
    let rows = ["  ⎿  You've hit your weekly limit · resets Dec 1, 9am"];
    const events: LimitEvent[] = [];
    const w = new LimitWatcher({ agents: () => [], onLimit: (e) => events.push(e), screen: async () => rows });
    await w.turnEnded([
      { id: 't1', transcript: null, key: 'k' },
      { id: 't2', transcript: '/x.jsonl', key: 'k2' },
    ]);
    await w.turnEnded([{ id: 't1', transcript: null, key: 'k' }]);
    expect(events.map((e) => `${e.terminalId}:${e.hit.kind}`)).toEqual(['t1:weekly']);
    rows = ['  ⎿  Login expired · Please run /login'];
    await w.turnEnded([{ id: 't1', transcript: null, key: 'k' }]);
    expect(events.map((e) => e.hit.kind)).toEqual(['weekly', 'logout']);
  });
});

describe('limit alert text', () => {
  const ev = (kind: 'session' | 'weekly' | 'logout', resets: string | null = null): LimitEvent => ({
    key: 'account:a|max',
    terminalId: 't9',
    hit: { kind, resets },
  });
  const cfg = { server: 'http://127.0.0.1:1', topic: 'test-topic', private: true };

  it('capital titles with the siren, generic message, priority 3, rotating_light', () => {
    const a = limitAlert(ev('session', '3pm (Asia/Kolkata)'), 1);
    expect(a).toMatchObject({ kind: 'limit', limit: 'session', title: '🚨 CLAUDE USAGE LIMIT REACHED', level: 'error' });
    expect(ntfyMessage(a, cfg)).toEqual({
      topic: 'test-topic',
      title: '🚨 CLAUDE USAGE LIMIT REACHED',
      message: 'Open Herdr to see which. Resets 3pm (Asia/Kolkata).',
      priority: 3,
      tags: ['rotating_light'],
    });
    expect(ntfyMessage(limitAlert(ev('weekly'), 1), cfg)).toMatchObject({
      title: '🚨 CLAUDE WEEKLY LIMIT REACHED',
      message: 'Open Herdr to see which.',
    });
    expect(ntfyMessage(limitAlert(ev('logout'), 1), { ...cfg, private: false })).toMatchObject({
      title: '🚨 CLAUDE LOGGED OUT',
      priority: 3,
    });
    // Nothing about the account or agent leaves in the text.
    expect(JSON.stringify(ntfyMessage(limitAlert(ev('weekly'), 1), cfg))).not.toMatch(/account|t9/);
  });

  it('goes out through the engine to the sinks and stays for new clients; herdr alerts unchanged', async () => {
    const sent: AttentionAlert[] = [];
    const engine = new AttentionEngine({ notifier: { name: 'x', notify: async (a) => void sent.push(a) } });
    engine.raise(limitAlert(ev('weekly'), Date.now()));
    engine.raise(limitAlert(ev('logout'), Date.now()));
    expect(sent.map((a) => a.title)).toEqual(['🚨 CLAUDE WEEKLY LIMIT REACHED', '🚨 CLAUDE LOGGED OUT']);
    expect(engine.recent).toHaveLength(2);
    const blocked = ntfyMessage({ ...limitAlert(ev('weekly'), 1), kind: 'blocked', title: 'x needs you', body: 'a / b' }, cfg);
    expect(blocked).toMatchObject({ title: 'An agent needs you', priority: 4, tags: ['warning'] });
  });
});
