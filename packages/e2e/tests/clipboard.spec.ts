import fs from 'node:fs';
import { CLIPBOARD_FILE, E2E_TOKEN, E2E_URL, signInLink } from '../lib/env.js';
import { expect, live, test } from './fixtures.js';

const CLIP = 'kubectl get pods -n héllo\n  second line with spaces';

// Plain HTTP on a phone isn't a secure context: record what the execCommand fallback copies.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __copied?: string; __copyOk?: boolean };
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
    const exec = document.execCommand.bind(document);
    document.execCommand = (cmd: string, ...rest: unknown[]) => {
      const ok = exec(cmd, ...(rest as [boolean, string]));
      if (cmd === 'copy') {
        const el = document.activeElement as HTMLTextAreaElement | null;
        w.__copied = el && 'value' in el ? el.value.slice(el.selectionStart, el.selectionEnd) : String(getSelection());
        w.__copyOk = ok;
      }
      return ok;
    };
  });
});

test('the clipboard icon shows the laptop clipboard and Copy puts it on the phone', async ({ page }) => {
  // The e2e bridge reads this file as its clipboard (lib/env.ts).
  fs.writeFileSync(CLIPBOARD_FILE, CLIP);
  try {
    await page.goto(signInLink(E2E_URL, E2E_TOKEN));
    await live(page);
    const button = page.getByRole('button', { name: 'Laptop clipboard' });
    await expect(button).toBeVisible();
    // 44 px on phones; the desktop sidebar head uses its own 30 px buttons (like Files next to it).
    const box = await button.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual((page.viewportSize()?.width ?? 0) >= 1024 ? 28 : 44);
    await button.click();
    const sheet = page.getByRole('dialog', { name: 'Laptop clipboard' });
    await expect(sheet.locator('.clip-text')).toHaveText(CLIP);
    await expect(sheet).toContainText(`${Buffer.byteLength(CLIP)} bytes`);
    await page.waitForTimeout(400); // the sheet's fade-in, for the screenshot
    await page.screenshot({ path: `${process.env.E2E_SHOTS ?? '.test-tmp/e2e'}/clipboard-${test.info().project.name}.png` });
    await sheet.getByRole('button', { name: 'Copy to this phone' }).click();
    await expect(sheet.getByRole('button', { name: 'Copied' })).toBeVisible();
    const got = await page.evaluate(() => {
      const w = window as unknown as { __copied?: string; __copyOk?: boolean };
      return { copied: w.__copied, ok: w.__copyOk };
    });
    expect(got).toEqual({ copied: CLIP, ok: true });
    // Refresh reads it again: now empty.
    fs.rmSync(CLIPBOARD_FILE);
    await sheet.getByRole('button', { name: 'Refresh' }).click();
    await expect(sheet.getByRole('status')).toHaveText('The laptop’s clipboard is empty.');
    await expect(sheet.getByRole('button', { name: 'Copy to this phone' })).toBeDisabled();
  } finally {
    fs.rmSync(CLIPBOARD_FILE, { force: true });
  }
});
