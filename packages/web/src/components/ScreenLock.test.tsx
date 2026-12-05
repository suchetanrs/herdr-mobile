// @vitest-environment jsdom
import type { World } from '@herdr-mobile/protocol';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sampleWorld } from '../test/fixtures';
import { renderWith } from '../test/render';
import { ScreenLockButton, screenLabels, UnlockedBanner } from './ScreenLock';

let posts: string[];
let status: number;

beforeEach(() => {
  posts = [];
  status = 200;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      posts.push(`${init?.method} ${url}`);
      const body = status === 200 ? { ok: true, locked: url.endsWith('/lock') } : { error: 'Couldn’t lock the screen' };
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const withScreen = (screen: World['screen']): World => ({ ...sampleWorld(), screen });
const button = () => screen.getByRole('button', { name: /Laptop screen/ });
let seq = 1;
const setLocked = (services: ReturnType<typeof renderWith>['services'], locked: boolean) =>
  act(() => {
    seq = services.store.getState().seq + 1;
    services.store.handle({ t: 'patch', seq, ops: [{ op: 'screen', value: { locked } }] });
  });

describe('Screen lock indicator', () => {
  it('is hidden when the bridge sends no screen', () => {
    renderWith(<ScreenLockButton />, withScreen(null));
    expect(screen.queryByRole('button', { name: /Laptop screen/ })).toBeNull();
    cleanup();
    renderWith(<ScreenLockButton />, sampleWorld());
    expect(screen.queryByRole('button', { name: /Laptop screen/ })).toBeNull();
  });

  it('red while unlocked: one tap locks, no question; turns green when the laptop says so', async () => {
    const { services } = renderWith(<ScreenLockButton />, withScreen({ locked: false }));
    expect(button().className).toContain('is-unlocked');
    expect(button().getAttribute('aria-label')).toBe('Laptop screen unlocked. Lock it');
    fireEvent.click(button());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(posts).toEqual(['POST /api/screen/lock']));
    expect(button().getAttribute('aria-busy')).toBe('true');
    setLocked(services, true);
    await waitFor(() => expect(button().className).toContain('is-locked'));
    expect(button().getAttribute('aria-busy')).toBe('false');
  });

  it('green while locked: a tap asks first; Cancel does nothing, Unlock unlocks', async () => {
    const { services } = renderWith(<ScreenLockButton />, withScreen({ locked: true }));
    expect(button().getAttribute('aria-label')).toBe('Laptop screen locked. Unlock it');
    fireEvent.click(button());
    const sheet = screen.getByRole('alertdialog', { name: 'Unlock screen?' });
    expect(sheet.textContent).toContain('Anyone at the laptop will see the desktop.');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(posts).toEqual([]);
    fireEvent.click(button());
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    await waitFor(() => expect(posts).toEqual(['POST /api/screen/unlock']));
    setLocked(services, false);
    await waitFor(() => expect(button().className).toContain('is-unlocked'));
  });

  it('says so when the bridge refuses', async () => {
    status = 502;
    const { services } = renderWith(<ScreenLockButton />, withScreen({ locked: false }));
    const shown = vi.spyOn(services.toasts, 'show');
    fireEvent.click(button());
    await waitFor(() => expect(shown).toHaveBeenCalled());
    expect(shown.mock.calls[0]?.[0]).toMatchObject({ title: 'Couldn’t lock the screen', level: 'error' });
    expect(button().getAttribute('aria-busy')).toBe('false');
  });

  it('unlocked: a filled "Unlocked" pill; locked: just the padlock', () => {
    const { services } = renderWith(<ScreenLockButton />, withScreen({ locked: false }));
    expect(button().querySelector('.screen-lock-pill')?.textContent).toBe('Unlocked');
    setLocked(services, true);
    expect(button().className).toContain('is-locked');
    expect(button().querySelector('.screen-lock-text')).toBeNull();
  });
});

describe('Laptop unlocked banner', () => {
  const banner = () => screen.queryByRole('alert');

  it('shows only while the laptop is unlocked', () => {
    renderWith(<UnlockedBanner />, withScreen(null));
    expect(banner()).toBeNull();
    cleanup();
    renderWith(<UnlockedBanner />, sampleWorld());
    expect(banner()).toBeNull();
    cleanup();
    const { services } = renderWith(<UnlockedBanner />, withScreen({ locked: true }));
    expect(banner()).toBeNull();
    setLocked(services, false);
    expect(banner()?.className).toContain('unlocked-banner');
    expect(banner()?.textContent).toContain('Laptop is unlocked');
    setLocked(services, true);
    expect(banner()).toBeNull();
  });

  it('Lock now locks in one tap, and the banner goes when the laptop says so', async () => {
    const { services } = renderWith(<UnlockedBanner />, withScreen({ locked: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Lock now' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(posts).toEqual(['POST /api/screen/lock']));
    setLocked(services, true);
    expect(banner()).toBeNull();
  });

  it('names a remote session (RDP) as such in the label, tooltip and banner', () => {
    expect(screenLabels(false, true)).toMatchObject({
      aria: 'Remote session unlocked. Lock it',
      title: 'Remote session unlocked: tap to lock',
      banner: 'Remote session is unlocked',
    });
    expect(screenLabels(true, true).aria).toBe('Remote session locked. Unlock it');
    expect(screenLabels(false, false)).toMatchObject({ aria: 'Laptop screen unlocked. Lock it', banner: 'Laptop is unlocked' });
    renderWith(
      <>
        <ScreenLockButton />
        <UnlockedBanner />
      </>,
      withScreen({ locked: false, remote: true }),
    );
    const b = screen.getByRole('button', { name: 'Remote session unlocked. Lock it' });
    expect(b.getAttribute('title')).toBe('Remote session unlocked: tap to lock');
    expect(screen.getByRole('alert').textContent).toContain('Remote session is unlocked');
  });
});
