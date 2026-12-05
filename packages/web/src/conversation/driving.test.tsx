// @vitest-environment jsdom
import type { ConversationServerMessage, ConvItem, World } from '@herdr-mobile/protocol';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { driving } from '../lib/driving';
import { speech } from '../lib/speech';
import { AgentScreen } from '../screens/AgentScreen';
import { FakeSynth, FakeUtterance } from '../test/fakeSpeech';
import { FakeWs } from '../test/fakeWs';
import { sampleWorld } from '../test/fixtures';
import { renderWith } from '../test/render';

const user = (id: string, text: string): ConvItem => ({ kind: 'user', id, ts: 0, text, source: 'prompt', images: 0 });
const reply = (id: string, text: string): ConvItem => ({ kind: 'assistant', id, ts: 0, text });

/** The agent screen on its Conversation tab, live on a fake socket, with `items` as the transcript. */
async function agent(items: ConvItem[]) {
  const world: World = sampleWorld();
  const t1 = world.terminals.t1;
  if (!t1) throw new Error('fixture');
  world.terminals.t1 = { ...t1, status: 'idle', word: 'idle', transcript: { format: 'claude' } as never };
  FakeWs.all = [];
  const r = renderWith(<AgentScreen terminalId="t1" view="conversation" />, world);
  r.services.conn.start();
  const ws = FakeWs.last();
  act(() => {
    ws.open();
    ws.receive({ t: 'welcome', v: 1, serverId: 'srv', heartbeatMs: 15000 });
    ws.receive({ t: 'snapshot', seq: 1, world, alerts: [] });
  });
  const send = (m: ConversationServerMessage) => act(() => ws.receive(m));
  // The Conversation view is a lazy chunk: wait for it to ask for the transcript.
  await vi.waitFor(() => expect(ws.json().some((m) => m.t === 'conv.open')).toBe(true));
  const open = ws
    .json()
    .filter((m) => m.t === 'conv.open')
    .at(-1) as { req: number };
  send({
    t: 'conv.opened',
    req: open.req,
    stream: 3,
    terminalId: 't1',
    source: { format: 'claude', session: 's', path: '/p.jsonl' },
    meta: {},
    v: 1,
    items,
    before: null,
  });
  return { ...r, ws, send };
}

const bar = () => screen.queryByRole('region', { name: 'Driving mode' });
const toggle = () => screen.getByRole('button', { name: /Driving mode/ });
const field = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
const listen = () => within(bar() as HTMLElement).getByRole('button', { name: /Listen to|Pause reading/ });

describe('driving mode', () => {
  let synth: FakeSynth;
  beforeEach(() => {
    synth = new FakeSynth();
    vi.stubGlobal('speechSynthesis', synth);
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
  });
  afterEach(() => {
    act(() => speech.close());
    act(() => driving.set(false));
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('the toggle shows the bar and is remembered on this device', async () => {
    const r = await agent([user('u1', 'q'), reply('a1', 'Hi.')]);
    await screen.findByText('Hi.');
    expect(bar()).toBeNull();
    fireEvent.click(toggle());
    expect(bar()).not.toBeNull();
    expect(toggle().getAttribute('aria-pressed')).toBe('true');
    expect(localStorage.getItem('hm.drive')).toBe('true');
    r.unmount();
    await agent([user('u1', 'q'), reply('a1', 'Hi.')]);
    await screen.findByText('Hi.');
    expect(bar()).not.toBeNull();
    fireEvent.click(toggle());
    expect(bar()).toBeNull();
    expect(localStorage.getItem('hm.drive')).toBeNull();
  });

  it('Speak focuses the Message box inside the tap (touchend) and shows the dictation hint', async () => {
    driving.set(true);
    await agent([user('u1', 'q'), reply('a1', 'Hi.')]);
    const speak = await screen.findByRole('button', { name: 'Speak' });
    const seen: string[] = [];
    let during = '';
    for (const type of ['touchstart', 'touchend', 'click']) speak.addEventListener(type, () => (during = type), true);
    field().addEventListener('focus', () => seen.push(during));
    const touch = (type: string, down: boolean) => {
      const t = { identifier: 1, clientX: 20, clientY: 20 };
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'touches', { value: down ? [t] : [] });
      Object.defineProperty(e, 'changedTouches', { value: [t] });
      speak.dispatchEvent(e);
    };
    touch('touchstart', true);
    touch('touchend', false);
    expect(seen).toEqual(['touchend']);
    expect(document.activeElement).toBe(field());
    fireEvent.click(speak);
    expect(seen).toEqual(['touchend']);
    expect(screen.getByRole('status').textContent).toBe('Tap 🎤 on the keyboard to dictate');
    // Dictated text lands in the composer (and its per-agent draft); leaving the field hides the hint.
    fireEvent.change(field(), { target: { value: 'dictated words' } });
    act(() => field().blur());
    expect(screen.queryByText(/Tap 🎤/)).toBeNull();
  });

  it('Send is the composer’s own send: disabled when empty, sends the text, clears the box', async () => {
    driving.set(true);
    const r = await agent([user('u1', 'q'), reply('a1', 'Hi.')]);
    const sent = vi.spyOn(r.services.terminals, 'send').mockResolvedValue(undefined as never);
    await screen.findByText('Hi.');
    const send = within(bar() as HTMLElement).getByRole('button', { name: 'Send' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(field(), { target: { value: 'hello agent' } });
    expect(send.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(send);
    });
    expect(sent).toHaveBeenCalledWith('t1', 'hello agent', false, true);
    expect(field().value).toBe('');
    expect(send.disabled).toBe(true);
  });

  it('Listen turns green on a new reply, reads the latest message, then goes back to normal', async () => {
    driving.set(true);
    const r = await agent([user('u1', 'q'), reply('a1', 'Old reply.')]);
    await screen.findByText('Old reply.');
    // What was on screen when driving mode opened counts as seen.
    expect(listen().classList.contains('ready')).toBe(false);
    r.send({ t: 'conv.items', stream: 3, items: [user('u2', 'more'), reply('a2', 'New one here. Second sentence.')] });
    expect(listen().classList.contains('ready')).toBe(true);
    expect(listen().getAttribute('aria-label')).toBe('Listen to the new reply');
    fireEvent.click(listen());
    expect(synth.texts).toEqual(['New one here.']);
    expect(speech.get()).toMatchObject({ key: 'a2', playing: true });
    expect(screen.getByRole('region', { name: 'Read aloud' })).toBeTruthy();
    expect(listen().classList.contains('ready')).toBe(false);
    expect(localStorage.getItem('hm.drive.heard.t1')).toBe('"a2"');
    // While reading the big buttons stay usable: Listen pauses and resumes the same message.
    fireEvent.click(listen());
    expect(speech.get()).toMatchObject({ key: 'a2', playing: false });
    fireEvent.click(listen());
    expect(speech.get()).toMatchObject({ key: 'a2', playing: true });
    expect((screen.getByRole('button', { name: 'Speak' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
