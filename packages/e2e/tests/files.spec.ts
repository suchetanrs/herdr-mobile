import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { E2E_TOKEN, E2E_URL, signInLink, WORK } from '../lib/env.js';
import { expect, live, test } from './fixtures.js';

// The file browser on the e2e bridge (the user's own home folder, read only). Downloads use files made here
// under .test-tmp/e2e/files; nothing outside it is written.
const link = (hash = '') => signInLink(E2E_URL, E2E_TOKEN, hash);
const FILES = path.join(WORK, 'files');
const NAME = 'hello wörld (1).bin';
const BYTES = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7) % 256));
const SHOTS = process.env.E2E_SHOTS;

test.describe.configure({ mode: 'serial' });

test.beforeAll(() => {
  fs.rmSync(FILES, { recursive: true, force: true });
  fs.mkdirSync(path.join(FILES, 'inner folder'), { recursive: true });
  fs.writeFileSync(path.join(FILES, NAME), BYTES);
  fs.writeFileSync(path.join(FILES, 'notes.dat'), 'plain notes\n');
  fs.writeFileSync(path.join(FILES, '.hidden-file'), 'hidden\n');
  fs.writeFileSync(path.join(FILES, 'inner folder', 'deep.txt'), 'deep\n');
});
test.afterAll(() => fs.rmSync(FILES, { recursive: true, force: true }));

async function openFiles(page: Page, project: string) {
  await page.goto(link());
  await live(page);
  // No folder remembered from an earlier test: start at home.
  await page.evaluate(() => {
    localStorage.removeItem('hm.files.dir');
    localStorage.removeItem('hm.files.hidden');
  });
  const button =
    project === 'desktop'
      ? page.locator('.sb-head').getByRole('button', { name: 'Files' })
      : page.locator('.topbar').getByRole('button', { name: 'Files' });
  if (project !== 'desktop') {
    const box = await button.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);
  }
  await button.click();
  await expect(page).toHaveURL(/#\/files$/);
}

const bar = (page: Page) => page.getByLabel('Path', { exact: true });
const row = (page: Page, name: string) =>
  page
    .locator('.fs-row')
    .filter({ has: page.locator('.fs-name', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) });

async function go(page: Page, typed: string) {
  await bar(page).fill(typed);
  await bar(page).press('Enter');
}

test('folder icon -> home -> into a folder -> crumb back -> path bar to a folder and a file (downloads) -> hidden toggle', async ({
  page,
}, info) => {
  test.skip(!WORK.startsWith(`${os.homedir()}/`), 'the checkout is not in the home folder');
  const home = os.homedir();
  const first = path.relative(home, WORK).split(path.sep)[0] as string;
  await openFiles(page, info.project.name);

  // $HOME: the path bar says ~, folders first.
  await expect(bar(page)).toHaveValue('~');
  await expect(row(page, first)).toBeVisible();
  await expect(page.locator('.fs-crumb.on')).toHaveText(path.basename(home));
  const names = await page.locator('.fs-name').allTextContents();
  expect(names.some((n) => n.startsWith('.'))).toBe(false);

  // Into a folder, then back with the crumb for home.
  await row(page, first).click();
  await expect(bar(page)).toHaveValue(`~/${first}`);
  await expect(page.locator('.fs-crumb.on')).toHaveText(first);
  expect((await page.locator('.fs-crumb').allTextContents()).slice(0, 2)).toEqual(['/', home.split('/')[1]]);
  await page.locator('.fs-crumb', { hasText: new RegExp(`^${path.basename(home)}$`) }).click();
  await expect(bar(page)).toHaveValue('~');
  // "/" is a crumb too.
  await page.locator('.fs-crumb', { hasText: /^\/$/ }).click();
  await expect(page.locator('.fs-crumb.on')).toHaveText('/');
  await expect(page.getByRole('button', { name: 'Up one folder' })).toBeDisabled();

  // The path bar: a folder (absolute) opens it.
  await go(page, FILES);
  await expect(row(page, NAME)).toBeVisible();
  await expect(bar(page)).toHaveValue(`~/${path.relative(home, FILES)}`);
  const order = await page.locator('.fs-name').allTextContents();
  expect(order[0]).toBe('inner folder');
  await expect(row(page, NAME).locator('.fs-meta')).toContainText('4.0 KB');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `files-${info.project.name}-folder.png`) });

  // The path bar: a file downloads it (right name, right bytes).
  const viaBar = page.waitForEvent('download');
  await go(page, `~/${path.relative(home, path.join(FILES, NAME))}`);
  const d1 = await viaBar;
  // WebKit on Linux turns spaces in a download's name into "_" itself; the UTF-8 "ö" (filename*) arrives intact.
  expect(info.project.use.browserName === 'webkit' ? d1.suggestedFilename().replace(/_/g, ' ') : d1.suggestedFilename()).toBe(NAME);
  expect(fs.readFileSync(await d1.path()).equals(BYTES)).toBe(true);
  await expect(page.locator('.fs-notice')).toContainText(`Downloading ${NAME}`);
  // A tap on a file row downloads it too.
  const viaRow = page.waitForEvent('download');
  await row(page, 'notes.dat').click();
  const d2 = await viaRow;
  expect(d2.suggestedFilename()).toBe('notes.dat');
  expect(fs.readFileSync(await d2.path(), 'utf8')).toBe('plain notes\n');
  // The page stayed where it was.
  await expect(page).toHaveURL(/#\/files$/);

  // A relative path from the folder shown.
  await go(page, 'inner folder');
  await expect(row(page, 'deep.txt')).toBeVisible();
  await page.getByRole('button', { name: 'Up one folder' }).click();
  await expect(row(page, NAME)).toBeVisible();

  // Hidden files: off, on, off; remembered.
  await expect(row(page, '.hidden-file')).toHaveCount(0);
  await expect(page.locator('.fs-foot')).toContainText('1 hidden');
  await page.getByRole('button', { name: /Hidden/ }).click();
  await expect(row(page, '.hidden-file')).toBeVisible();
  await expect(page.getByRole('button', { name: /Hidden/ })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: /Hidden/ }).click();
  await expect(row(page, '.hidden-file')).toHaveCount(0);

  // Errors: missing, and the bridge's own config folder (private even with a session).
  await go(page, '~/hm-e2e-no-such-folder');
  await expect(page.locator('.state-card h3')).toHaveText('Not found');
  await go(page, path.join(WORK, 'cfg'));
  await expect(page.locator('.state-card h3')).toHaveText('Private');
  await page.getByRole('button', { name: 'Back to the folder' }).click();
  await expect(row(page, NAME)).toBeVisible();
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `files-${info.project.name}-hidden-off.png`) });

  // Remembers the folder: leave and come back.
  if (info.project.name === 'desktop') await page.locator('.sb-label-link').click();
  else await page.getByRole('button', { name: 'Back' }).click();
  await expect(page).not.toHaveURL(/#\/files$/);
  await expect(page.locator('.space-row-name, .space-line-name').first()).toBeVisible();
  await page.waitForTimeout(400);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `files-${info.project.name}-spaces.png`) });
  await (info.project.name === 'desktop' ? page.locator('.sb-head') : page.locator('.topbar'))
    .getByRole('button', { name: 'Files' })
    .click();
  await expect(row(page, NAME)).toBeVisible();
});

test('downloads need the session: a signed-out page gets 401, other sites 403', async ({ request }) => {
  const url = `${E2E_URL}/api/fs/download?path=${encodeURIComponent(path.join(FILES, 'notes.dat'))}`;
  expect((await request.get(url)).status()).toBe(401);
  expect((await request.get(url, { headers: { 'sec-fetch-site': 'cross-site' } })).status()).toBe(403);
});

test('git-ignored entries are dimmed (.gitignore, info/exclude, inside an ignored folder, .git), tracked ones not; still navigable', async ({
  page,
}, info) => {
  const repo = path.join(WORK, 'files-git');
  fs.rmSync(repo, { recursive: true, force: true });
  fs.mkdirSync(path.join(repo, 'build', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src'));
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore' });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'build/\n*.log\n');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), 'mine.txt\n');
  for (const f of ['build/deep/out.bin', 'debug.log', 'tracked.log', 'mine.txt', 'README.md', 'src/app.ts'])
    fs.writeFileSync(path.join(repo, f), 'x\n');
  git('add', '-f', 'tracked.log', 'README.md');
  try {
    await openFiles(page, info.project.name);
    await page.getByRole('button', { name: /Hidden/ }).click();
    await go(page, repo);
    await expect(row(page, 'README.md')).toBeVisible();
    const dim = async (name: string) => (await row(page, name).getAttribute('class'))?.includes('fs-ignored') ?? false;
    for (const n of ['build', 'debug.log', 'mine.txt', '.git']) expect(await dim(n), n).toBe(true);
    for (const n of ['src', 'README.md', 'tracked.log', '.gitignore']) expect(await dim(n), n).toBe(false);
    const color = (name: string) =>
      row(page, name)
        .locator('.fs-name')
        .evaluate((el) => getComputedStyle(el).color);
    expect(await color('debug.log')).not.toBe(await color('README.md'));
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `files-${info.project.name}-ignored.png`) });
    await row(page, 'build').click();
    await row(page, 'deep').click();
    await expect(row(page, 'out.bin')).toHaveClass(/fs-ignored/);
    const dl = page.waitForEvent('download');
    await row(page, 'out.bin').click();
    expect((await dl).suggestedFilename()).toBe('out.bin');
  } finally {
    await page.evaluate(() => localStorage.removeItem('hm.files.hidden')).catch(() => {});
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a folder downloads as a zip: confirm sheet counts, the gitignore toggle recounts, the zip holds exactly the files', async ({
  page,
}, info) => {
  const parent = path.join(WORK, 'files-zip');
  const repo = path.join(parent, 'zip me');
  fs.rmSync(parent, { recursive: true, force: true });
  fs.mkdirSync(path.join(repo, 'build'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore' });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'build/\n*.log\n');
  const big = Buffer.from(Array.from({ length: 700 * 1024 }, (_, i) => (i * 13 + (i >> 11)) % 256));
  const files: Record<string, Buffer> = {
    '.gitignore': Buffer.from('build/\n*.log\n'),
    'README.md': Buffer.from('# zip me\n'),
    'src/main.py': Buffer.from('print("hi")\n'),
    'src/deep/data ö.bin': big,
  };
  for (const [f, b] of Object.entries(files)) fs.writeFileSync(path.join(repo, f), b);
  fs.writeFileSync(path.join(repo, 'build', 'out.o'), 'obj');
  fs.writeFileSync(path.join(repo, 'debug.log'), 'log');
  try {
    await openFiles(page, info.project.name);
    await expect(bar(page)).toHaveValue('~');
    await go(page, parent);
    await expect(row(page, 'zip me')).toBeVisible();
    await row(page, 'zip me').getByRole('button', { name: 'Download zip me as a zip' }).click();
    const sheet = page.getByRole('dialog', { name: 'Download zip me as a zip' });
    await expect(sheet).toBeVisible();
    // Gitignored files left out by default: 4 files (.gitignore, README.md, main.py, the big one).
    await expect(sheet.locator('.zip-count')).toContainText('4 files');
    const toggle = sheet.getByRole('checkbox', { name: /Leave out gitignored files/ });
    await expect(toggle).toBeChecked();
    if (SHOTS) {
      await page.waitForTimeout(500);
      await page.screenshot({ path: path.join(SHOTS, `files-${info.project.name}-zip-sheet.png`) });
    }
    await sheet.locator('.zip-toggle').click();
    await expect(toggle).not.toBeChecked();
    // Everything now, .git included.
    await expect(sheet.locator('.zip-count')).not.toContainText(/^4 files/);
    const all = Number((await sheet.locator('.zip-count b').textContent())?.replace(/\D/g, ''));
    expect(all).toBeGreaterThan(6);
    await sheet.locator('.zip-toggle').click();
    await expect(sheet.locator('.zip-count')).toContainText('4 files');

    const dl = page.waitForEvent('download');
    await sheet.getByRole('button', { name: /^Download$/ }).click();
    const d = await dl;
    expect(info.project.use.browserName === 'webkit' ? d.suggestedFilename().replace(/_/g, ' ') : d.suggestedFilename()).toBe('zip me.zip');
    await expect(sheet).toHaveCount(0);
    await expect(page.locator('.fs-notice')).toContainText('Zipping zip me');
    const zip = path.join(parent, `got-${info.project.name}.zip`);
    fs.copyFileSync(await d.path(), zip);
    const listed = execFileSync('unzip', ['-Z1', zip]).toString().trim().split('\n').sort();
    expect(listed).toEqual(
      Object.keys(files)
        .map((f) => `zip me/${f}`)
        .sort(),
    );
    const out = path.join(parent, `out-${info.project.name}`);
    execFileSync('unzip', ['-q', zip, '-d', out]);
    for (const [f, b] of Object.entries(files)) expect(fs.readFileSync(path.join(out, 'zip me', f)).equals(b), f).toBe(true);

    // The e2e bridge's own config folder (token, sessions) and diag file sit in the work folder: never zipped.
    const whole = await page.request.get(`${E2E_URL}/api/fs/zip?path=${encodeURIComponent(WORK)}&skipIgnored=0`);
    expect(whole.status()).toBe(200);
    const body = await whole.body();
    expect(body.includes(Buffer.from(E2E_TOKEN))).toBe(false);
    const wz = path.join(parent, `work-${info.project.name}.zip`);
    fs.writeFileSync(wz, body);
    const names = execFileSync('unzip', ['-Z1', wz]).toString().trim().split('\n');
    expect(names).toContain(`e2e/files-zip/zip me/README.md`);
    expect(names.filter((n) => n.startsWith('e2e/cfg/') || n.endsWith('diag.jsonl') || n.endsWith('sessions.json'))).toEqual([]);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('folder zips need the session: a signed-out page gets 401, other sites 403', async ({ request }) => {
  for (const p of ['/api/fs/zip/plan', '/api/fs/zip']) {
    const url = `${E2E_URL}${p}?path=${encodeURIComponent(FILES)}`;
    expect((await request.get(url)).status()).toBe(401);
    expect((await request.get(url, { headers: { 'sec-fetch-site': 'cross-site' } })).status()).toBe(403);
  }
});

test('Upload: an image, a text file and a same-name file land in the folder shown, byte for byte; the list refreshes', async ({
  page,
}, info) => {
  const dir = path.join(WORK, `files-upload-${info.project.name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'already here\n');
  // A real (tiny) PNG, a text file, and a second "notes.txt" that must not replace the one there.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR4nGP8z8DwnwEIGBkZGRgYGAAkBAQB/+M+5QAAAABJRU5ErkJggg==',
    'base64',
  );
  const text = Buffer.from('hello from the phone ö\n'.repeat(2000));
  const dup = Buffer.from('the uploaded notes\n');
  try {
    await openFiles(page, info.project.name);
    await expect(bar(page)).toHaveValue('~');
    await go(page, dir);
    await expect(row(page, 'notes.txt')).toBeVisible();
    const upload = page.getByRole('button', { name: 'Upload files to this folder' });
    // 44 px on phones; the desktop's mouse layout uses its 32 px buttons like the rest of the row.
    const box = await upload.boundingBox();
    const min = info.project.name === 'desktop' ? 32 : 44;
    expect(box?.width).toBeGreaterThanOrEqual(min);
    expect(box?.height).toBeGreaterThanOrEqual(min);
    const chooser = page.waitForEvent('filechooser');
    await upload.click();
    const fc = await chooser;
    expect(fc.isMultiple()).toBe(true);
    await fc.setFiles([
      { name: 'photo.png', mimeType: 'image/png', buffer: png },
      { name: 'big note ö.txt', mimeType: 'text/plain', buffer: text },
      { name: 'notes.txt', mimeType: 'text/plain', buffer: dup },
    ]);
    const list = page.locator('.up-list');
    await expect(list.locator('.up-title')).toHaveText('Uploaded 3 of 3');
    await expect(list).toContainText('Done · saved as notes (1).txt');
    // The list refreshed: the new files are there, highlighted.
    for (const n of ['photo.png', 'big note ö.txt', 'notes (1).txt']) {
      await expect(row(page, n)).toBeVisible();
      await expect(row(page, n)).toHaveClass(/fs-fresh/);
    }
    await expect(row(page, 'notes.txt')).not.toHaveClass(/fs-fresh/);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `files-${info.project.name}-uploaded.png`) });
    expect(fs.readFileSync(path.join(dir, 'photo.png')).equals(png)).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'big note ö.txt')).equals(text)).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'notes (1).txt')).equals(dup)).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8')).toBe('already here\n');
    expect(fs.readdirSync(dir).filter((n) => n.includes('.upload-'))).toEqual([]);
    expect(fs.statSync(path.join(dir, 'photo.png')).mode & 0o111).toBe(0);
    await list.getByRole('button', { name: 'Dismiss uploads' }).click();
    await expect(list).toHaveCount(0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('uploads need the session: a signed-out client gets 401, other sites 403; the e2e config folder is refused', async ({
  request,
  page,
}) => {
  const url = `${E2E_URL}/api/fs/upload?dir=${encodeURIComponent(FILES)}&name=x.txt`;
  expect((await request.post(url, { data: Buffer.from('x') })).status()).toBe(401);
  expect((await request.post(url, { data: Buffer.from('x'), headers: { 'sec-fetch-site': 'cross-site' } })).status()).toBe(403);
  await page.goto(link());
  await live(page);
  const cfg = path.join(WORK, 'cfg');
  const r = await page.request.post(`${E2E_URL}/api/fs/upload?dir=${encodeURIComponent(cfg)}&name=x.txt`, { data: Buffer.from('x') });
  expect(r.status()).toBe(403);
  expect(fs.existsSync(path.join(cfg, 'x.txt'))).toBe(false);
});
