// @vitest-environment jsdom
import type { SpaceView, TerminalView } from '@herdr-mobile/protocol';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpaceScreen } from '../screens/SpaceScreen';
import { SpacesScreen } from '../screens/SpacesScreen';
import { sampleWorld } from '../test/fixtures';
import { renderWith } from '../test/render';
import { RowMenu } from './RowMenu';

let posts: Array<{ url: string; body: unknown }>;
beforeEach(() => {
  posts = [];
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      posts.push({ url, body: JSON.parse(String(init?.body ?? 'null')) });
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A real tap: pointerdown first (it ends the long-press guard), then the click. */
const tap = (el: HTMLElement) => {
  fireEvent.pointerDown(el);
  fireEvent.click(el);
};
const archivedHead = () => screen.queryByRole('button', { name: /^Archived/ });

describe('Archived on the Spaces screen', () => {
  it('an archived space leaves its section for a folded "Archived N" at the bottom; the fold is remembered', () => {
    const w = sampleWorld();
    w.spaces.spB = { ...(w.spaces.spB as SpaceView), archived: true };
    const r = renderWith(<SpacesScreen />, w);
    // beta (blocked) is no longer under "Needs you"; its blocked agent isn't listed either.
    expect(screen.queryByText('beta')).toBeNull();
    expect(screen.queryByText('deploy')).toBeNull();
    const head = archivedHead() as HTMLElement;
    expect(head.textContent).toContain('1');
    expect(head.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(head);
    const body = r.container.querySelector('.archived-body') as HTMLElement;
    expect(within(body).getByText('beta')).toBeTruthy();
    cleanup();
    renderWith(<SpacesScreen />, w);
    expect((archivedHead() as HTMLElement).getAttribute('aria-expanded')).toBe('true');
  });

  it('nothing archived: no section; a patch archiving a space moves it live', () => {
    const w = sampleWorld();
    const { services } = renderWith(<SpacesScreen />, w);
    expect(archivedHead()).toBeNull();
    expect(screen.getByText('beta')).toBeTruthy();
    act(() =>
      services.store.handle({ t: 'patch', seq: 2, ops: [{ op: 'space', value: { ...(w.spaces.spB as SpaceView), archived: true } }] }),
    );
    expect(screen.queryByText('beta')).toBeNull();
    expect(archivedHead()).toBeTruthy();
  });

  it('right-click (or hold) a space: Archive space / Restore space post to the bridge', async () => {
    const w = sampleWorld();
    w.spaces.spC = { ...(w.spaces.spC as SpaceView), archived: true };
    const r = renderWith(
      <>
        <SpacesScreen />
        <RowMenu />
      </>,
      w,
    );
    fireEvent.contextMenu(r.container.querySelector('[data-press="space:spB"]') as HTMLElement, { clientX: 40, clientY: 40 });
    tap(screen.getByText('Archive space'));
    await waitFor(() => expect(posts).toEqual([{ url: '/api/archive', body: { kind: 'space', id: 'spB', archived: true } }]));
    fireEvent.click(archivedHead() as HTMLElement);
    fireEvent.contextMenu(r.container.querySelector('[data-press="space:spC"]') as HTMLElement, { clientX: 40, clientY: 40 });
    tap(screen.getByText('Restore space'));
    await waitFor(() => expect(posts[1]).toEqual({ url: '/api/archive', body: { kind: 'space', id: 'spC', archived: false } }));
  });
});

describe('Archived on a space screen', () => {
  it('an archived agent folds into "Archived" at the bottom; its menu offers Restore', async () => {
    const w = sampleWorld();
    w.terminals.t3 = { ...(w.terminals.t3 as TerminalView), archived: true, title: 'the archived one' };
    window.location.hash = '#/space/spA';
    const r = renderWith(
      <>
        <SpaceScreen spaceId="spA" />
        <RowMenu />
      </>,
      w,
    );
    expect(r.container.querySelector('[data-press="t3"]')).toBeNull();
    expect(r.container.querySelector('[data-press="t1"]')).toBeTruthy();
    fireEvent.click(archivedHead() as HTMLElement);
    const row = r.container.querySelector('.archived-body [data-press="t3"]') as HTMLElement;
    fireEvent.contextMenu(row, { clientX: 40, clientY: 40 });
    expect(screen.queryByText('Archive')).toBeNull();
    tap(screen.getByText('Restore'));
    await waitFor(() => expect(posts).toEqual([{ url: '/api/archive', body: { kind: 'agent', id: 't3', archived: false } }]));
    // A live agent: Archive.
    fireEvent.contextMenu(r.container.querySelector('[data-press="t1"]') as HTMLElement, { clientX: 40, clientY: 40 });
    tap(screen.getByText('Archive'));
    await waitFor(() => expect(posts[1]).toEqual({ url: '/api/archive', body: { kind: 'agent', id: 't1', archived: true } }));
  });

  it('an archived space: its rows stay, under a note with Restore; an agent there offers Restore space', async () => {
    const w = sampleWorld();
    w.spaces.spA = { ...(w.spaces.spA as SpaceView), archived: true };
    const r = renderWith(
      <>
        <SpaceScreen spaceId="spA" />
        <RowMenu />
      </>,
      w,
    );
    expect(screen.getByText(/This space is archived/)).toBeTruthy();
    expect(archivedHead()).toBeNull();
    expect(r.container.querySelector('[data-press="t1"]')).toBeTruthy();
    fireEvent.contextMenu(r.container.querySelector('[data-press="t1"]') as HTMLElement, { clientX: 40, clientY: 40 });
    expect(screen.queryByText('Archive')).toBeNull();
    tap(screen.getByText('Restore space'));
    await waitFor(() => expect(posts).toEqual([{ url: '/api/archive', body: { kind: 'space', id: 'spA', archived: false } }]));
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(posts).toHaveLength(2));
  });
});
