import fs from 'node:fs';
import path from 'node:path';
import { parseClientMessage, type SubagentInfo, type ToolItem } from '@herdr-mobile/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeFormat, claudeSubagentFormat } from '../src/transcripts/claude.js';
import { ConversationHub } from '../src/transcripts/hub.js';
import type { Located } from '../src/transcripts/locate.js';
import { listSubagents, RUNNING_QUIET_MS, subagentPath, subagentsDir } from '../src/transcripts/subagents.js';
import { rmDir, tmpDir, until } from './helpers/tmp.js';
import { entry, jsonl } from './helpers/transcript.js';

/** A subagent's own entries: the same shapes, all sidechain, with its agentId (Claude Code 2.1.x). */
const side = (agentId: string, e: Record<string, unknown>) => ({ ...e, isSidechain: true, agentId, sessionId: 'sess' });

const launched = (agentId: string) => ({
  isAsync: true,
  status: 'async_launched',
  agentId,
  description: 'x',
  prompt: 'x',
  outputFile: '/tmp/x',
});

/**
 * The real layout, synthetic content:
 *   sess.jsonl                     main: background Agent A, sync Agent B, Agent C (no transcript), Agent D (meta without toolUseId)
 *   sess/subagents/agent-aaa1.*    A, which itself starts nested N
 *   sess/subagents/agent-nnn5.*    N (parentAgentId aaa1), still running
 *   sess/subagents/agent-bbb2.*    B, finished
 *   sess/subagents/agent-ddd4.*    D, quiet for long (done), meta has no toolUseId: mapped by the result's agentId
 */
function build(dir: string): { session: string; sub: string } {
  const proj = path.join(dir, 'projects', '-home-me-proj');
  const sub = path.join(proj, 'sess', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  const session = path.join(proj, 'sess.jsonl');
  fs.writeFileSync(
    session,
    jsonl(
      entry.prompt('use subagents'),
      entry.tool('toolu_A', 'Agent', { description: 'List files', prompt: 'list them', run_in_background: true }),
      entry.result('toolu_A', [{ type: 'text', text: 'Async agent launched successfully.\nagentId: aaa1' }], launched('aaa1')),
      entry.tool('toolu_B', 'Agent', { description: 'Count lines', prompt: 'count' }),
      entry.result('toolu_B', [{ type: 'text', text: 'There are 42 lines.' }], {
        status: 'completed',
        agentId: 'bbb2',
        totalDurationMs: 1234,
        content: [],
      }),
      entry.tool('toolu_C', 'Task', { description: 'Old task', prompt: 'p' }),
      entry.result('toolu_C', 'done long ago', null),
      entry.tool('toolu_D', 'Agent', { description: 'Resumed one', prompt: 'p', run_in_background: true }),
      entry.result('toolu_D', 'launched', launched('ddd4')),
    ),
  );
  fs.writeFileSync(
    path.join(sub, 'agent-aaa1.jsonl'),
    jsonl(
      side('aaa1', entry.prompt('list them')),
      side('aaa1', entry.meta('<system-reminder>context</system-reminder>')),
      side('aaa1', entry.text('Listing.')),
      side('aaa1', entry.tool('toolu_N', 'Agent', { description: 'Nested look', prompt: 'look' })),
      side('aaa1', entry.result('toolu_N', 'launched', launched('nnn5'))),
      side('aaa1', entry.text('Two files: a and b.')),
      side('aaa1', entry.tool('toolu_H', 'SubagentHandback', { message: 'Report: **two** files.' })),
      side('aaa1', entry.result('toolu_H', '{"success":true}', null)),
    ),
  );
  const meta = (id: string, m: Record<string, unknown>) =>
    fs.writeFileSync(path.join(sub, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'general-purpose', spawnDepth: 1, ...m }));
  meta('aaa1', { description: 'List files', toolUseId: 'toolu_A', requestShape: 'background', finished: true });
  fs.writeFileSync(path.join(sub, 'agent-nnn5.jsonl'), jsonl(side('nnn5', entry.prompt('look')), side('nnn5', entry.text('Looking…'))));
  meta('nnn5', { description: 'Nested look', toolUseId: 'toolu_N', parentAgentId: 'aaa1', spawnDepth: 2 });
  fs.writeFileSync(path.join(sub, 'agent-bbb2.jsonl'), jsonl(side('bbb2', entry.prompt('count')), side('bbb2', entry.text('42'))));
  meta('bbb2', { description: 'Count lines', toolUseId: 'toolu_B', finished: true });
  fs.writeFileSync(path.join(sub, 'agent-ddd4.jsonl'), jsonl(side('ddd4', entry.prompt('p'))));
  meta('ddd4', { requestShape: 'background' });
  const old = new Date(Date.now() - RUNNING_QUIET_MS - 60_000);
  fs.utimesSync(path.join(sub, 'agent-ddd4.jsonl'), old, old);
  return { session, sub };
}

const parse = (format: typeof claudeFormat, file: string) => {
  const p = format.createParser();
  const items = [];
  const results = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    const out = p.push(JSON.parse(line));
    items.push(...out.items);
    results.push(...out.results);
  }
  return { items, results };
};

/** The web's mapping (conversation/ConversationView.tsx subagentOf), on the server's data. */
const mapCard = (t: ToolItem, list: SubagentInfo[]) =>
  list.find((s) => s.toolUseId === t.id) ?? (t.result?.agentId ? list.find((s) => s.agentId === t.result?.agentId) : undefined) ?? null;

describe('subagents of a Claude Code session', () => {
  let dir = '';
  beforeEach(() => {
    dir = tmpDir('subagents');
  });
  afterEach(() => rmDir(dir));

  it('lists them from the session folder: ids, Agent call, parent, running/done', () => {
    const { session } = build(dir);
    expect(subagentsDir(session)).toBe(path.join(path.dirname(session), 'sess', 'subagents'));
    const list = listSubagents(session);
    expect(list).toEqual([
      {
        agentId: 'aaa1',
        toolUseId: 'toolu_A',
        description: 'List files',
        agentType: 'general-purpose',
        parentAgentId: null,
        status: 'done',
      },
      {
        agentId: 'bbb2',
        toolUseId: 'toolu_B',
        description: 'Count lines',
        agentType: 'general-purpose',
        parentAgentId: null,
        status: 'done',
      },
      { agentId: 'ddd4', toolUseId: null, description: null, agentType: 'general-purpose', parentAgentId: null, status: 'done' },
      {
        agentId: 'nnn5',
        toolUseId: 'toolu_N',
        description: 'Nested look',
        agentType: 'general-purpose',
        parentAgentId: 'aaa1',
        status: 'running',
      },
    ]);
    expect(listSubagents(path.join(dir, 'none.jsonl'))).toEqual([]);
  });

  it('maps every Agent card to its transcript (meta toolUseId, else the result agentId), nested too; never guesses', () => {
    const { session, sub } = build(dir);
    const list = listSubagents(session);
    const main = parse(claudeFormat, session);
    const cards = main.items.filter((i): i is ToolItem => i.kind === 'tool');
    const results = new Map(main.results.map((r) => [r.id, r.result]));
    const withResults = cards.map((c) => ({ ...c, result: results.get(c.id) ?? null }));
    expect(withResults.map((c) => c.result?.agentId ?? null)).toEqual(['aaa1', 'bbb2', null, 'ddd4']);
    expect(withResults.map((c) => mapCard(c, list)?.agentId ?? null)).toEqual(['aaa1', 'bbb2', null, 'ddd4']);
    // Inside A: its nested call maps to N.
    const a = parse(claudeSubagentFormat, path.join(sub, 'agent-aaa1.jsonl'));
    const nested = a.items.find((i): i is ToolItem => i.kind === 'tool');
    expect(nested && mapCard(nested, list)?.agentId).toBe('nnn5');
    expect(a.items.map((i) => i.kind)).toEqual(['user', 'assistant', 'tool', 'assistant', 'assistant']);
    expect(a.items[0]).toMatchObject({ kind: 'user', text: 'list them' });
    // The final report (SubagentHandback) reads as the subagent's last reply.
    expect(a.items[4]).toMatchObject({ kind: 'assistant', text: 'Report: **two** files.' });
    // The main format leaves sidechain entries out (they are only the subagent's own history).
    expect(parse(claudeFormat, path.join(sub, 'agent-aaa1.jsonl')).items).toEqual([]);
  });

  it('guards the path: only <session>/subagents/agent-<id>.jsonl, no symlinks, no odd ids', () => {
    const { session, sub } = build(dir);
    expect(subagentPath(session, 'aaa1')).toBe(path.join(sub, 'agent-aaa1.jsonl'));
    for (const bad of ['../aaa1', 'a/b', '', '..', 'aaa1.jsonl', 'x'.repeat(65), 'zzz9']) expect(subagentPath(session, bad)).toBeNull();
    const outside = path.join(dir, 'secret.jsonl');
    fs.writeFileSync(outside, jsonl(entry.prompt('secret')));
    fs.symlinkSync(outside, path.join(sub, 'agent-evil.jsonl'));
    expect(subagentPath(session, 'evil')).toBeNull();
    fs.mkdirSync(path.join(sub, 'agent-dir.jsonl'));
    expect(subagentPath(session, 'dir')).toBeNull();
    expect(listSubagents(session).map((s) => s.agentId)).toEqual(['aaa1', 'bbb2', 'ddd4', 'nnn5']);
    // A session folder that is a link elsewhere is not served (nor listed).
    const other = path.join(dir, 'projects', '-other');
    fs.mkdirSync(path.join(other, 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(other, 'subagents', 'agent-ooo1.jsonl'), jsonl(entry.prompt('x')));
    fs.symlinkSync(other, path.join(path.dirname(session), 'linked'));
    const linked = path.join(path.dirname(session), 'linked.jsonl');
    fs.writeFileSync(linked, '');
    expect(subagentPath(linked, 'ooo1')).toBeNull();
    expect(listSubagents(linked)).toEqual([]);
    expect(subagentPath(path.join(dir, 'not-a-session'), 'aaa1')).toBeNull();
  });

  it('streams a subagent through the hub: page, live tail, older pages, the list as it changes, no_history', async () => {
    const { session, sub } = build(dir);
    // A second turn (a message sent to the subagent later), so a 1-turn page leaves an older one.
    fs.appendFileSync(path.join(sub, 'agent-aaa1.jsonl'), jsonl(side('aaa1', entry.prompt('and the hidden ones?'))));
    const located: Located = { format: claudeFormat, source: { format: 'claude', session: 'sess', path: session } };
    const hub = new ConversationHub({ locate: (id) => (id === 't1' ? located : 'gone'), pollMs: 30, graceMs: 30, subagentPollMs: 30 });
    const batches: string[] = [];
    const lists: SubagentInfo[][] = [];
    const client = {
      onBatch: (b: { items: Array<{ kind: string; text?: string }> }) => batches.push(...b.items.map((i) => i.text ?? i.kind)),
      onReset() {},
      onClosed() {},
      onSubagents: (l: SubagentInfo[]) => lists.push(l),
    };
    const { handle, page, subagents } = await hub.open('t1', client, 1, 'aaa1');
    expect(handle.source.path).toBe(path.join(sub, 'agent-aaa1.jsonl'));
    expect(subagents.map((s) => s.agentId)).toEqual(['aaa1', 'bbb2', 'ddd4', 'nnn5']);
    expect(page.items).toMatchObject([{ kind: 'user', text: 'and the hidden ones?' }]);
    expect(page.before).not.toBeNull();
    const older = await handle.more(page.before as number, 4);
    expect(older.items.map((i) => i.kind)).toEqual(['user', 'assistant', 'tool', 'assistant', 'assistant']);
    expect(older.before).toBeNull();
    // Live: the subagent keeps writing.
    fs.appendFileSync(path.join(sub, 'agent-aaa1.jsonl'), jsonl(side('aaa1', entry.text('Also .env (hidden).'))));
    await until(() => batches.includes('Also .env (hidden).'));
    // A new subagent shows up in the list; N finishing too.
    fs.writeFileSync(path.join(sub, 'agent-eee6.jsonl'), jsonl(side('eee6', entry.prompt('new'))));
    fs.writeFileSync(
      path.join(sub, 'agent-nnn5.meta.json'),
      JSON.stringify({ toolUseId: 'toolu_N', parentAgentId: 'aaa1', description: 'Nested look', finished: true }),
    );
    const last = await until(() =>
      lists.find((l) => l.some((s) => s.agentId === 'eee6') && l.every((s) => s.agentId === 'eee6' || s.status === 'done')),
    );
    expect(last.find((s) => s.agentId === 'eee6')?.status).toBe('running');
    // Unknown / unsafe ids: no history (never a guess), and nothing outside the folder.
    await expect(hub.open('t1', client, 4, 'zzz9')).rejects.toMatchObject({ code: 'no_history' });
    await expect(hub.open('t1', client, 4, '../sess')).rejects.toMatchObject({ code: 'no_history' });
    await expect(hub.open('tx', client, 4, 'aaa1')).rejects.toMatchObject({ code: 'not_found' });
    // A subagent stream stays on its file when the terminal moves to another session.
    hub.refresh();
    expect(hub.openCount).toBe(1);
    handle.close();
    hub.stop();
  });

  it('accepts conv.open with a subagent id, refuses unsafe ones', () => {
    const ok = parseClientMessage(JSON.stringify({ t: 'conv.open', req: 1, terminalId: 't1', subagent: 'a0123456789abcdef' }));
    expect(ok).toMatchObject({ subagent: 'a0123456789abcdef' });
    for (const bad of ['../x', 'a b', '', 'x'.repeat(65), 5])
      expect(parseClientMessage(JSON.stringify({ t: 'conv.open', req: 1, terminalId: 't1', subagent: bad }))).toBeNull();
  });
});
