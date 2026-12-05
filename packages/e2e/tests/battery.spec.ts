import { E2E_TOKEN, E2E_URL, signInLink } from '../lib/env.js';
import { expect, live, test } from './fixtures.js';

// The e2e bridge reads a fake power_supply dir (lib/env.ts): 77%, charging.
test('the laptop battery shows bottom right of Spaces', async ({ page }, info) => {
  await page.goto(signInLink(E2E_URL, E2E_TOKEN));
  await live(page);
  const pill = page.getByRole('img', { name: 'Laptop battery 77%, charging' });
  await expect(pill).toBeVisible();
  await expect(pill).toHaveText('77%');
  await expect(pill.locator('.battery-bolt')).toHaveCount(1);
  const box = await pill.boundingBox();
  const vp = page.viewportSize();
  if (!box || !vp) throw new Error('no box');
  // Bottom right: in the right half and the bottom 60 px (desktop: the status bar).
  expect(box.x).toBeGreaterThan(vp.width / 2);
  expect(box.y + box.height).toBeGreaterThan(vp.height - 60);
  expect(box.y + box.height).toBeLessThanOrEqual(vp.height);
  if (info.project.name === 'desktop') await expect(page.locator('.statusbar').getByRole('img', { name: /Laptop battery/ })).toBeVisible();
});
