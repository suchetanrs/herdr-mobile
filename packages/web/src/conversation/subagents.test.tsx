// @vitest-environment jsdom
import type { ConversationServerMessage, ConvItem, SubagentInfo, ToolItem, World } from '@herdr-mobile/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServicesContext } from '../hooks/app';
import type { Services } from '../lib/app';
import { depth, parseRoute, type Route, routeHash } from '../lib/router';
import { FakeWs } from '../test/fakeWs';
import { sampleWorld } from '../test/fixtures';
import { renderWith } from '../test/render';
import { ConversationView, subagentOf } from './ConversationView';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const agentCard = (id: string, description: string, agentId?: string): ToolItem => ({
  kind: 'tool',
  id,
  ts: 0,
  name: 'Agent',
  input: { type: 'agent', summary: description, description, prompt: 'do it', background: true },
  result: { isError: false, text: 'launched', ...(agentId ? { agentId } : {}) },
});
const reply = (id: string, text: string): ConvItem => ({ kind: 'assistant', id, ts: 0, text });
const info = (agentId: string, toolUseId: string | null, more: Partial<SubagentInfo> = {}): SubagentInfo => ({
  agentId,
  toolUseId,
  description: null,
  agentType: 'general-purpose',
  parentAgentId: null,
  status: 'done',
  ...more,
});

function live(world: World) {
  FakeWs.all = [];
  const r = renderWith(<div />, world);
  r.services.conn.start();
  const ws = FakeWs.last();
  ws.open();
  ws.receive({ t: 'welcome', v: 1, serverId: 'srv', heartbeatMs: 15000 });
  ws.receive({ t: 'snapshot', seq: 1, world, alerts: [] });
  const send = (m: ConversationServerMessage) => act(() => ws.receive(m));
  const lastOpen = () =>
    ws
      .json()
      .filter((m) => m.t === 'conv.open')
      .at(-1) as { req: number; subagent?: string };
  return { ...r, ws, send, lastOpen };
}

function Provide({ services, children }: { services: Services; children: ReactNode }) {
  return <ServicesContext.Provider value={services}>{children}</ServicesContext.Provider>;
}
const wrap =
  (services: Services) =>
  ({ children }: { children: ReactNode }) => <Provide services={services}>{children}</Provide>;

const source = { format: 'claude', session: 's', path: '/h/.claude/projects/p/s.jsonl' };

describe('subagent routes', () => {
  it('round-trips the opened subagents, deeper each level; drops odd ids', () => {
    const r: Route = { name: 'agent', terminalId: 'rohan/t7', view: 'conversation', sub: ['a1', 'b2'] };
    expect(routeHash(r)).toBe('#/a/rohan%2Ft7/conversation/sub/a1/b2');
    expect(parseRoute(routeHash(r))).toEqual(r);
    expect(depth(r)).toBe(4);
    expect(depth({ name: 'agent', terminalId: 't', view: 'conversation', sub: ['a1'] })).toBe(3);
    expect(parseRoute('#/a/t1/conversation/sub/..%2Fx/ok')).toEqual({ name: 'agent', terminalId: 't1', view: 'conversation', sub: ['ok'] });
    expect(parseRoute('#/a/t1/conversation/sub')).toEqual({ name: 'agent', terminalId: 't1', view: 'conversation' });
    // The Terminal tab has no subagents.
    expect(routeHash({ name: 'agent', terminalId: 't1', view: 'terminal', sub: ['a1'] })).toBe('#/a/t1/terminal');
  });
});

describe('agent cards -> subagents', () => {
  it('maps by the call id in the meta, else by the agentId in the result; null when neither', () => {
    const list = [info('a1', 'toolu_A'), info('d4', null)];
    expect(subagentOf(agentCard('toolu_A', 'x'), list)?.agentId).toBe('a1');
    expect(subagentOf(agentCard('toolu_D', 'x', 'd4'), list)?.agentId).toBe('d4');
    expect(subagentOf(agentCard('toolu_C', 'x'), list)).toBeNull();
    expect(subagentOf(agentCard('toolu_E', 'x', 'zz'), list)).toBeNull();
    expect(subagentOf(reply('r', 'hi'), list)).toBeNull();
  });

  it('shows Open (with a working dot while it runs) or "History not available", and opens the subagent', () => {
    const world = sampleWorld();
    const t1 = world.terminals.t1;
    if (!t1) throw new Error('fixture');
    const { services, send, lastOpen } = live(world);
    const opened = vi.fn();
    render(<ConversationView t={t1} onStop={() => {}} onShowTerminal={() => {}} onOpenSubagent={opened} />, { wrapper: wrap(services) });
    const items = [agentCard('toolu_A', 'List files'), agentCard('toolu_C', 'Old task')];
    // An older bridge (no list): the cards stay as they were.
    send({ t: 'conv.opened', req: lastOpen().req, stream: 3, terminalId: 't1', source, meta: {}, v: 1, items, before: null });
    expect(screen.queryByText('Open')).toBeNull();
    expect(screen.queryByText('History not available')).toBeNull();
    send({ t: 'conv.subagents', stream: 3, subagents: [info('a1', 'toolu_A', { description: 'List files', status: 'running' })] });
    expect(screen.getByText('Working')).toBeTruthy();
    expect(screen.getByText('History not available')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open the subagent’s conversation' }));
    expect(opened).toHaveBeenCalledWith('a1');
    send({ t: 'conv.subagents', stream: 3, subagents: [info('a1', 'toolu_A', { status: 'done' })] });
    expect(screen.queryByText('Working')).toBeNull();
    services.conn.stop();
  });
});

describe('subagent conversation', () => {
  it('opens the subagent stream: header + breadcrumb, read only (no Stop), working while it runs, back and crumbs', () => {
    const world = sampleWorld();
    const t1 = world.terminals.t1;
    if (!t1) throw new Error('fixture');
    const { services, send, lastOpen, ws } = live(world);
    const onBack = vi.fn();
    const onCrumb = vi.fn();
    const opened = vi.fn();
    const view = render(
      <ConversationView
        t={t1}
        onStop={() => {}}
        onShowTerminal={() => {}}
        onOpenSubagent={opened}
        subagent={{ chain: ['a1', 'n5'], onBack, onCrumb }}
      />,
      { wrapper: wrap(services) },
    );
    const open = lastOpen();
    expect(open).toMatchObject({ terminalId: 't1', subagent: 'n5' });
    send({
      t: 'conv.opened',
      req: open.req,
      stream: 5,
      terminalId: 't1',
      source: { ...source, path: '/h/.claude/projects/p/s/subagents/agent-n5.jsonl' },
      meta: { model: 'claude-haiku-4-5' },
      v: 2,
      subagent: 'n5',
      subagents: [
        info('a1', 'toolu_A', { description: 'List files' }),
        info('n5', 'toolu_N', { description: 'Nested look', parentAgentId: 'a1', status: 'running' }),
        info('x9', 'toolu_X', { description: 'Deeper', parentAgentId: 'n5' }),
      ],
      items: [
        { kind: 'user', id: 'u', ts: 0, text: 'look around', source: 'prompt', images: 0 },
        reply('r', 'Found two files.'),
        agentCard('toolu_X', 'Deeper'),
      ],
      before: null,
    });
    expect(screen.getByText('Subagent: Nested look')).toBeTruthy();
    expect(screen.getByText('look around')).toBeTruthy();
    expect(screen.getByText('Start of this subagent')).toBeTruthy();
    expect(screen.getByText(/^Working/)).toBeTruthy();
    expect(screen.queryByText('Stop')).toBeNull();
    // Copy and read aloud work per message, like the main chat.
    expect(screen.getByRole('button', { name: 'Copy the reply' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back to the parent conversation' }));
    expect(onBack).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Main chat' }));
    expect(onCrumb).toHaveBeenCalledWith(0);
    fireEvent.click(screen.getByRole('button', { name: 'List files' }));
    expect(onCrumb).toHaveBeenCalledWith(1);
    // Nested: its own cards open deeper.
    fireEvent.click(screen.getByRole('button', { name: 'Open the subagent’s conversation' }));
    expect(opened).toHaveBeenCalledWith('x9');
    send({ t: 'conv.subagents', stream: 5, subagents: [info('n5', 'toolu_N', { description: 'Nested look', status: 'done' })] });
    expect(screen.queryByText(/^Working/)).toBeNull();
    view.unmount();
    expect(ws.json().some((m) => m.t === 'conv.close' && m.stream === 5)).toBe(true);
    services.conn.stop();
  });

  it('names the subagent at once from the list the main chat already has', () => {
    const world = sampleWorld();
    const t1 = world.terminals.t1;
    if (!t1) throw new Error('fixture');
    const { services, send, lastOpen } = live(world);
    services.conversations.open('t1');
    send({
      t: 'conv.opened',
      req: lastOpen().req,
      stream: 2,
      terminalId: 't1',
      source,
      meta: {},
      v: 2,
      subagents: [info('a1', 'toolu_A', { description: 'List files' })],
      items: [],
      before: null,
    });
    render(
      <ConversationView t={t1} onStop={() => {}} onShowTerminal={() => {}} subagent={{ chain: ['a1'], onBack() {}, onCrumb() {} }} />,
      { wrapper: wrap(services) },
    );
    expect(screen.getByText('Subagent: List files')).toBeTruthy();
    expect(screen.getByText('Loading the subagent’s conversation…')).toBeTruthy();
    services.conn.stop();
  });

  it('says "History not available" when the bridge has no transcript for it', () => {
    const world = sampleWorld();
    const t1 = world.terminals.t1;
    if (!t1) throw new Error('fixture');
    const { services, send, lastOpen } = live(world);
    render(
      <ConversationView t={t1} onStop={() => {}} onShowTerminal={() => {}} subagent={{ chain: ['zz'], onBack() {}, onCrumb() {} }} />,
      { wrapper: wrap(services) },
    );
    send({ t: 'conv.error', req: lastOpen().req, code: 'no_history', message: 'History not available for this subagent' });
    expect(screen.getByText('History not available')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Back to the parent conversation' })).toBeTruthy();
    expect(screen.queryByText('Show the terminal')).toBeNull();
    services.conn.stop();
  });
});
