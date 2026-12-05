import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { E2E_TOKEN, E2E_URL, LOG_FILE, readState, signInLink } from '../lib/env.js';
import { expect, live, test } from './fixtures.js';

// The screen lock indicator against the e2e bridge's fake adapter (HERDR_MOBILE_SCREEN_ADAPTER=fake): the laptop's
// real screen is never locked or unlocked here. The fake's state is shared by the projects, so each starts from it.
const SHOTS = process.env.E2E_SHOTS;
const GREEN = 'rgb(166, 189, 145)'; // --ansi2 (dark)
const WHITE = 'rgb(255, 255, 255)'; // on the red pill

const indicator = (page: Page, project: string) =>
  (project === 'desktop' ? page.locator('.sb-head') : page.locator('.topbar')).locator('.screen-lock');

async function expectState(page: Page, project: string, locked: boolean) {
  const b = indicator(page, project);
  await expect(b).toHaveClass(locked ? /is-locked/ : /is-unlocked/);
  await expect(b).toHaveAttribute('aria-label', locked ? 'Laptop screen locked. Unlock it' : 'Laptop screen unlocked. Lock it');
  if (locked) {
    await expect(b).toHaveCSS('color', GREEN);
  } else {
    // A filled red pill with a white padlock.
    await expect(b).toHaveCSS('color', WHITE);
    await expect(b.locator('.screen-lock-pill')).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  }
}

async function unlockWithConfirm(page: Page, project: string) {
  await indicator(page, project).click();
  const sheet = page.getByRole('alertdialog', { name: 'Unlock screen?' });
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText('Anyone at the laptop will see the desktop.');
  await sheet.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expectState(page, project, false);
}

test('screen lock: top left, green when locked, red when unlocked; lock is one tap, unlock asks', async ({ page }, info) => {
  const project = info.project.name;
  await page.goto(signInLink(E2E_URL, E2E_TOKEN));
  await live(page);
  const b = indicator(page, project);
  await expect(b).toBeVisible();
  const box = await b.boundingBox();
  expect(box?.width).toBeGreaterThanOrEqual(44);
  expect(box?.height).toBeGreaterThanOrEqual(44);
  // Top left: nothing in its bar starts left of it.
  const barBox = await (project === 'desktop' ? page.locator('.sb-head') : page.locator('.topbar')).boundingBox();
  expect((box?.x ?? 99) - (barBox?.x ?? 0)).toBeLessThan(12);

  if ((await b.getAttribute('class'))?.includes('is-locked')) {
    // Locked: Cancel leaves it locked and sends nothing.
    await b.click();
    const sheet = page.getByRole('alertdialog', { name: 'Unlock screen?' });
    await sheet.getByRole('button', { name: 'Cancel' }).click();
    await expect(sheet).toHaveCount(0);
    await expectState(page, project, true);
    await unlockWithConfirm(page, project);
  }
  await expectState(page, project, false);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `screen-${project}-unlocked.png`) });

  // Unlocked (red): one tap locks, no question.
  await b.click();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expectState(page, project, true);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `screen-${project}-locked.png`) });

  // Locked (green): Cancel keeps it locked, Unlock unlocks.
  await b.click();
  const sheet = page.getByRole('alertdialog', { name: 'Unlock screen?' });
  await expect(sheet).toBeVisible();
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `screen-${project}-confirm.png`) });
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  await expectState(page, project, true);
  await unlockWithConfirm(page, project);

  // Logged with the device's name.
  const log = fs.readFileSync(LOG_FILE, 'utf8');
  expect(log).toContain('screen locked from');
  expect(log).toContain('screen unlocked from');
});

// Task 43: unlocked must be impossible to miss (filled pulsing red pill + a red banner on every screen); locked stays calm.
const banner = (page: Page) => page.locator('.unlocked-banner');

async function titleFits(page: Page, project: string) {
  const title = page.locator(project === 'desktop' ? '.sb-title' : '.topbar .topbar-title');
  await expect(title).toHaveText('Herdr');
  expect(await title.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  // Nothing in the bar is pushed past the right edge either.
  const overflow = await page.locator(project === 'desktop' ? '.sb-head' : '.topbar').evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

test('unlocked: red pulsing pill + banner on Spaces and agent screens; Lock now locks; locked is calm', async ({ page }, info) => {
  const project = info.project.name;
  const phone = project !== 'desktop';
  await page.goto(signInLink(E2E_URL, E2E_TOKEN));
  await live(page);
  const b = indicator(page, project);
  if ((await b.getAttribute('class'))?.includes('is-locked')) await unlockWithConfirm(page, project);
  await expectState(page, project, false);

  // The pill: filled red, glowing (an animation), static under reduced motion.
  const pill = b.locator('.screen-lock-pill');
  await expect(pill).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(pill).toHaveCSS('animation-name', 'unlocked-glow');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(pill).toHaveCSS('animation-name', 'none');
  expect(await pill.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe('none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // The banner: right under the top bar, full width, pushing the content down (not over it).
  await expect(banner(page)).toBeVisible();
  await expect(banner(page)).toContainText('Laptop is unlocked');
  await banner(page).evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished))); // its slide-in
  const bb = await banner(page).boundingBox();
  if (phone) {
    const bar = await page.locator('.topbar').boundingBox();
    expect(Math.abs((bb?.y ?? 0) - ((bar?.y ?? 0) + (bar?.height ?? 0)))).toBeLessThan(2);
    expect(bb?.width).toBe(page.viewportSize()?.width);
    const next = await page.locator('.screen > .screen-body, .screen > :not(.topbar):not(.banner)').first().boundingBox();
    expect(next?.y ?? 0).toBeGreaterThanOrEqual((bb?.y ?? 0) + (bb?.height ?? 0) - 1);
  }
  await titleFits(page, project);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `unlocked-${project}-spaces.png`) });

  // Phones: the title fits at 375 and 393 px wide too, unlocked (the wider state).
  if (phone) {
    const size = page.viewportSize();
    for (const width of [375, 393]) {
      await page.setViewportSize({ width, height: size?.height ?? 800 });
      await titleFits(page, project);
      await expect(b).toBeVisible();
    }
    if (size) await page.setViewportSize(size);
  }

  // The agent screen shows the banner too.
  await page.goto(`${E2E_URL}/#/a/${encodeURIComponent(readState().conv)}/conversation`);
  await expect(page.locator('.conv-list')).toBeVisible();
  await expect(banner(page)).toBeVisible();
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `unlocked-${project}-agent.png`) });

  // Lock now: one tap, no question; the banner goes.
  await banner(page).getByRole('button', { name: 'Lock now' }).click();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(banner(page)).toHaveCount(0);

  // Locked: back on Spaces, the calm green padlock, no pill text, no glow, no banner.
  await page.goto(`${E2E_URL}/#/`);
  await live(page);
  await expectState(page, project, true);
  await expect(b.locator('.screen-lock-text')).toHaveCount(0);
  await expect(pill).toHaveCSS('animation-name', 'none');
  await expect(pill).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(banner(page)).toHaveCount(0);
  await titleFits(page, project);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `unlocked-${project}-locked.png`) });
});
