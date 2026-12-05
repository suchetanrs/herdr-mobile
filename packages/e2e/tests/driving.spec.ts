import type { Page } from '@playwright/test';
import { E2E_TOKEN, E2E_URL, readState, signInLink } from '../lib/env.js';
import { expect, test } from './fixtures.js';

// Driving mode against the fake agent (scripts/fake-agent.py replies to each message), with a recording
// speechSynthesis put in before the page loads (as read-aloud.spec.ts does).
const state = readState();
const hash = `#/a/${encodeURIComponent(state.conv)}/conversation`;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    const spoken: string[] = [];
    w.__spoken = spoken;
    class Utterance {
      rate = 1;
      lang = '';
      voice = null;
      onend: (() => void) | null = null;
      onerror: ((e: { error: string }) => void) | null = null;
      constructor(public text: string) {}
    }
    let current: Utterance | null = null;
    const synth = {
      speaking: false,
      pending: false,
      getVoices: () => [],
      speak(u: Utterance) {
        spoken.push(u.text);
        current = u;
      },
      cancel() {
        const u = current;
        current = null;
        if (u) setTimeout(() => u.onerror?.({ error: 'interrupted' }), 0);
      },
      pause() {},
      resume() {},
      addEventListener() {},
      removeEventListener() {},
    };
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: synth });
    Object.defineProperty(window, 'SpeechSynthesisUtterance', { configurable: true, writable: true, value: Utterance });
    // Which event was being dispatched when the Message box got focus (focus must come inside the touch on iOS).
    w.__focusDuring = [];
    for (const type of ['touchstart', 'touchend', 'pointerdown', 'mousedown', 'click']) {
      window.addEventListener(type, () => (w.__dispatching = type), { capture: true });
      window.addEventListener(type, () => (w.__dispatching = null));
    }
    window.addEventListener(
      'focusin',
      (e) => {
        if ((e.target as HTMLElement).classList.contains('composer-input')) (w.__focusDuring as unknown[]).push(w.__dispatching ?? null);
      },
      { capture: true },
    );
  });
});

const spoken = (page: Page) => page.evaluate(() => (window as unknown as { __spoken: string[] }).__spoken);

test('driving mode: big Speak / Send / Listen, remembered on this device', async ({ page, isMobile }, info) => {
  test.skip(info.project.name === 'android', 'iPhone and desktop');
  await page.goto(signInLink(E2E_URL, E2E_TOKEN, hash));
  await expect(page.locator('.conv-list')).toContainText('E2E seeded prompt');
  const tap = (sel: ReturnType<Page['locator']>) => (isMobile ? sel.tap() : sel.click());

  await tap(page.getByRole('button', { name: 'Driving mode' }));
  const bar = page.getByRole('region', { name: 'Driving mode' });
  await expect(bar).toBeVisible();
  const speak = bar.getByRole('button', { name: 'Speak' });
  const send = bar.getByRole('button', { name: 'Send' });
  const listen = bar.locator('.drive-listen');
  for (const b of [speak, send, listen]) expect((await b.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(64);
  // The conversation stays visible under the bar.
  await expect(page.locator('.conv-scroll')).toBeVisible();
  await expect(send).toBeDisabled();
  await expect(listen).not.toHaveClass(/ready/);

  // Speak: the Message box gets focus inside the tap (touchend on the iPhone) and the dictation hint shows.
  await tap(speak);
  const box = page.getByRole('textbox', { name: 'Message' });
  await expect(box).toBeFocused();
  const during = await page.evaluate(() => (window as unknown as { __focusDuring: unknown[] }).__focusDuring);
  expect(during[0]).toBe(isMobile ? 'touchend' : 'click');
  await expect(bar.getByText('Tap 🎤 on the keyboard to dictate')).toBeVisible();

  // Send: the composer's own send, then the fake agent's reply turns Listen green.
  const words = `driving check ${info.project.name}`;
  await box.fill(words);
  await expect(send).toBeEnabled();
  await tap(send);
  await expect(box).toHaveValue('');
  await expect(page.locator('.conv-list')).toContainText(`You said ${words}`, { timeout: 15_000 });
  await expect(listen).toHaveClass(/ready/);
  if (process.env.E2E_SCREENS) await page.screenshot({ path: `${process.env.E2E_SCREENS}/driving-${info.project.name}.png` });

  // Listen reads the latest message with the read-aloud player, then goes back to normal.
  await tap(listen);
  await expect.poll(() => spoken(page)).toHaveLength(1);
  expect((await spoken(page))[0]).toMatch(new RegExp(`^You said ${words}`));
  await expect(page.getByRole('region', { name: 'Read aloud' })).toBeVisible();
  await expect(listen).not.toHaveClass(/ready/);
  await expect(listen).toHaveAttribute('aria-pressed', 'true');
  // The big buttons stay usable while reading.
  await expect(speak).toBeEnabled();

  // Remembered on this device.
  await page.reload();
  await expect(page.getByRole('region', { name: 'Driving mode' })).toBeVisible();
  await expect(page.locator('.drive-listen')).not.toHaveClass(/ready/);
});
