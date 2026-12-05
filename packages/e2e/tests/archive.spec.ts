import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { ARCHIVE_FILE, E2E_TOKEN, E2E_URL, REPO, readState, signInLink } from '../lib/env.js';
import { expect, live, test } from './fixtures.js';

// The e2e bridge keeps its own archive file (lib/env.ts), so nothing here touches the user's real archive.
const archived = () => {
  try {
    return JSON.parse(fs.readFileSync(ARCHIVE_FILE, 'utf8')) as { spaces: string[]; agents: string[] };
  } catch {
    return { spaces: [], agents: [] };
  }
};
/** The desktop mods' helper, as my-spaces runs it, pointed at the e2e file. */
const modSet = (kind: string, id: string, on: boolean) =>
  execFileSync('python3', ['-I', path.join(REPO, 'herdr-mods/mods/my-spaces/archive.py'), 'set', kind, id, on ? 'on' : 'off'], {
    env: { ...process.env, HERDR_MOBILE_ARCHIVE_FILE: ARCHIVE_FILE },
  });

/**
 * A long press (phone; mouse input, Playwright can't hold a touch) or a right-click (desktop). On the phone a live
 * list can shift under the finger (a real agent's inline answer loading scrolls the page), which correctly cancels a
 * press: then it tries again (back where it was if the release opened the row).
 */
async function hold(page: Page, row: Locator, desktop: boolean): Promise<void> {
  if (desktop) return row.click({ button: 'right' });
  const menu = page.getByRole('menu');
  for (let attempt = 0; attempt < 4; attempt++) {
    const hash = await page.evaluate(() => window.location.hash);
    // Not during a screen slide (a View Transition takes the pointer), and still.
    await page.waitForFunction(() => !document.documentElement.dataset.nav);
    await row.scrollIntoViewIfNeeded();
    let box = await row.boundingBox();
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(150);
      const next = await row.boundingBox();
      if (next && box && next.y === box.y) break;
      box = next;
    }
    await page.waitForTimeout(250);
    if (!box) throw new Error('no box');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(700);
    await page.mouse.up();
    if (
      await menu.waitFor({ state: 'visible', timeout: 1500 }).then(
        () => true,
        () => false,
      )
    )
      return;
    if ((await page.evaluate(() => window.location.hash)) !== hash) {
      await page.evaluate((h) => {
        window.location.hash = h;
      }, hash);
      await page.waitForTimeout(600);
    }
  }
  throw new Error('long press never opened the menu');
}

test('Archive / Restore a space and an agent; folded "Archived" section; the mods’ helper syncs live', async ({ page }, info) => {
  const desktop = info.project.name === 'desktop';
  fs.rmSync(ARCHIVE_FILE, { force: true });
  try {
    await page.goto(signInLink(E2E_URL, E2E_TOKEN));
    await live(page);
    const scope = page.locator(desktop ? '.main-page' : '.spaces-screen');
    const first = scope.locator('[data-press^="space:"]').first();
    const press = (await first.getAttribute('data-press')) as string;
    const id = press.slice('space:'.length);
    const head = scope.getByRole('button', { name: /^Archived/ });
    await expect(head).toHaveCount(0);

    await hold(page, first, desktop);
    await page.getByRole('menuitem', { name: 'Archive space' }).click();
    await expect.poll(() => archived().spaces).toEqual([id]);
    await expect(head).toHaveAttribute('aria-expanded', 'false');
    await expect(head).toContainText('1');
    await expect(scope.locator(`[data-press="${press}"]`)).toHaveCount(0);
    if (desktop)
      await expect(
        page
          .locator('.sidebar')
          .getByRole('button', { name: /^Archived/ })
          .first(),
      ).toBeVisible();
    await head.click();
    const inArchive = scope.locator(`.archived-body [data-press="${press}"]`);
    await expect(inArchive).toBeVisible();
    await page.screenshot({ path: path.join(REPO, `claude_playbook/herdr_mobile/data/screens/archive-${info.project.name}-spaces.png`) });
    // The fold is remembered on this device.
    await page.reload();
    await live(page);
    await expect(head).toHaveAttribute('aria-expanded', 'true');

    await hold(page, inArchive, desktop);
    await page.getByRole('menuitem', { name: 'Restore space' }).click();
    await expect.poll(() => archived().spaces).toEqual([]);
    await expect(head).toHaveCount(0);

    // The desktop mods write the same file: the page follows live.
    modSet('space', id, true);
    await expect(head).toContainText('1');
    modSet('space', id, false);
    await expect(head).toHaveCount(0);

    // An agent (the e2e throwaway shell, in "Not in a space"): Archive moves it to the space screen's Archived section.
    const shell = readState().shell;
    await page.goto(`${E2E_URL}/#/s/~unplaced`);
    const view = page.locator(desktop ? '.main-page' : '.screen').last();
    const row = view.locator(`[data-press="${shell}"]`);
    await hold(page, row, desktop);
    await page.getByRole('menuitem', { name: 'Archive', exact: true }).click();
    await expect.poll(() => archived().agents).toEqual([shell]);
    const agentsHead = view.getByRole('button', { name: /^Archived/ });
    await expect(agentsHead).toBeVisible();
    if ((await agentsHead.getAttribute('aria-expanded')) === 'false') await agentsHead.click();
    await expect(view.locator(`.archived-body [data-press="${shell}"]`)).toBeVisible();
    await page.screenshot({ path: path.join(REPO, `claude_playbook/herdr_mobile/data/screens/archive-${info.project.name}-agents.png`) });
    await hold(page, view.locator(`.archived-body [data-press="${shell}"]`), desktop);
    await page.getByRole('menuitem', { name: 'Restore', exact: true }).click();
    await expect.poll(() => archived().agents).toEqual([]);
    await expect(agentsHead).toHaveCount(0);
    await expect(row).toBeVisible();
  } finally {
    fs.rmSync(ARCHIVE_FILE, { force: true });
  }
});
