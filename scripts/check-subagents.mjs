// Live check of the subagent viewer with a real `claude --model haiku` in a throwaway terminal (a private bridge on
// 127.0.0.1:8788, seen sync off, built web). One Claude session, all devices at once (iPhone 15 on WebKit, Pixel 7,
// desktop), so every device sees the subagent while it runs:
//   a long reply first (so the main chat scrolls), then Claude starts one subagent (Agent tool) that lists the folder,
//   waits, and lists it again. Per device: the Agent card shows Open with a working dot; the main chat is scrolled to
//   a place that isn't the end; Open -> "Subagent: <description>", the subagent's prompt and its messages, the
//   composer replaced by the read-only note; new items arrive while it runs; back (button / browser back / the
//   "Main chat" crumb) -> the main chat at the same scroll position. Then the dot goes once it's done. No page errors.
// Kills and removes the terminal at the end.
// usage: npm run build && node scripts/check-subagents.mjs [iphone|android|desktop ...]
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, devices, webkit } from 'playwright';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const WORK = path.join(REPO, '.test-tmp/subagents');
const SHOTS = process.env.CHECK_SHOTS_DIR ?? path.join(REPO, '.test-tmp/screens');
const PORT = 8788;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = `sa-check-${'s'.repeat(40)}`;
const NAME = 'hm-sub-live';
const which = process.argv.slice(2).length ? process.argv.slice(2) : ['iphone', 'android', 'desktop'];
/** How each device goes back from the subagent. */
const BACK = { iphone: 'button', android: 'browser', desktop: 'crumb' };

const hc = (...a) => execFileSync('hc', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const hcJson = (cmd, ...a) => JSON.parse(hc(cmd, '--json', ...a));
const screen = (addr) => hcJson('read', addr).text;
const word = (addr) => hcJson('get', addr).status?.state ?? null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(200);
  }
};
let failed = 0;
const check = (ok, what, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? ` ${detail}` : ''}`);
  return ok;
};

function webkitEnv() {
  const lib = path.join(REPO, '.test-tmp/webkit-libs/root/usr/lib/x86_64-linux-gnu');
  const libs = ['libyuv.so.0', 'libgav1.so.1', 'libavif.so.16'].map((f) => path.join(lib, f));
  if (!libs.every((f) => fs.existsSync(f))) return undefined;
  process.env.PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = '1';
  return { ...process.env, LD_PRELOAD: libs.join(':') };
}
const swiftshader = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
const DEVICES = {
  iphone: async () => ({
    browser: await webkit.launch({ env: webkitEnv() }),
    ctx: (({ defaultBrowserType, ...d }) => d)(devices['iPhone 15']),
  }),
  android: async () => ({ browser: await chromium.launch({ args: swiftshader }), ctx: devices['Pixel 7'] }),
  desktop: async () => ({ browser: await chromium.launch({ args: swiftshader }), ctx: { viewport: { width: 1440, height: 900 } } }),
};

fs.rmSync(path.join(WORK, 'run'), { recursive: true, force: true });
fs.mkdirSync(path.join(WORK, 'run'), { recursive: true });
for (const f of ['alpha.txt', 'beta.md', 'gamma.py']) fs.writeFileSync(path.join(WORK, 'run', f), `${f}\n`);
fs.mkdirSync(SHOTS, { recursive: true });
const log = fs.openSync(path.join(WORK, 'bridge.log'), 'w');
const bridge = spawn(process.execPath, [path.join(REPO, 'packages/server/dist/main.js')], {
  cwd: REPO,
  stdio: ['ignore', log, log],
  env: {
    ...process.env,
    HERDR_MOBILE_HOST: '127.0.0.1',
    HERDR_MOBILE_BIND: 'loopback',
    HERDR_MOBILE_PORT: String(PORT),
    HERDR_MOBILE_CONFIG_DIR: path.join(WORK, 'cfg'),
    HERDR_MOBILE_TOKEN: TOKEN,
    HERDR_MOBILE_SEEN_SYNC: '0',
    HERDR_MOBILE_INCLUDE_UNPLACED: '1',
    HERDR_MOBILE_ACCOUNTS: '0',
  },
});

const LONG = 'Reply with a markdown bulleted list of the numbers 1 to 120, one number per bullet. Use no tools.';
const TASK =
  'Use the Agent tool exactly once to launch one general-purpose subagent with the description "List the files here". ' +
  'Give it this task: "Use the Bash tool to run ls -la. Then use the Bash tool to run sleep 25. Then run ls -la again. ' +
  'Reply with the file names." Do not run any commands yourself. When it reports back, reply with just the word DONE.';

async function open(name, addr) {
  const { browser, ctx } = await DEVICES[name]();
  const page = await (await browser.newContext({ ...ctx, colorScheme: 'dark' })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${BASE}/#token=${TOKEN}&/a/${addr}/conversation`);
  return { name, browser, page, errors };
}

async function device(d) {
  const { name, page, errors } = d;
  const say = (ok, what, detail) => check(ok, `[${name}] ${what}`, detail);
  const shot = (what) => page.screenshot({ path: path.join(SHOTS, `subagent-${name}-${what}.png`) }).catch(() => {});
  const main = page.locator('.conv-scroll').first();
  const openBtn = page.getByRole('button', { name: 'Open the subagent’s conversation' }).first();
  const card = await until(async () => (await openBtn.count()) > 0, 120000);
  if (!say(Boolean(card), 'Agent card shows Open')) return;
  const dot = await until(async () => (await page.locator('.tool-sub .sub-working').count()) > 0, 5000);
  say(Boolean(dot), 'working dot on the card while it runs');
  // The main chat somewhere that isn't the end (the card in view, then a bit up).
  await openBtn.scrollIntoViewIfNeeded();
  await main.evaluate((el) => {
    el.scrollTop = Math.max(0, el.scrollTop - 150);
  });
  await sleep(300);
  const before = await main.evaluate((el) => ({ top: el.scrollTop, end: el.scrollHeight - el.clientHeight }));
  say(before.top < before.end - 40, 'main chat scrolled away from the end', JSON.stringify(before));
  await shot('main');
  const cardVisible = await openBtn.isVisible();
  if (!cardVisible) await openBtn.scrollIntoViewIfNeeded();
  const anchor = cardVisible ? before.top : await main.evaluate((el) => el.scrollTop);
  await openBtn.click();
  const layer = page.locator('.sub-layer');
  const titleNow = async () => ((await layer.locator('.sub-title').count()) ? await layer.locator('.sub-title').textContent() : null);
  const title = (await until(async () => /List the files/i.test((await titleNow()) ?? '') && titleNow(), 10000)) || (await titleNow());
  say(/Subagent: List the files here/i.test(title ?? ''), 'header names the subagent', JSON.stringify(title));
  say(
    /#\/a\/[^/]+\/conversation\/sub\/[A-Za-z0-9_-]+$/.test(page.url()),
    'address has the subagent',
    page.url().replace(/#token=[^&]*&?/, ''),
  );
  const prompt = await until(async () => (await layer.getByText(/run ls -la/).count()) > 0, 15000);
  say(Boolean(prompt), 'subagent’s task shown as its first message');
  say(
    (await page.locator('.agent-input-note').count()) === 1 &&
      (await page.locator('.composer textarea, .agent-input textarea').count()) === 0,
    'composer replaced by the read-only note',
  );
  say((await layer.getByText('Stop', { exact: true }).count()) === 0, 'no Stop in the subagent');
  const rows0 = await layer.locator('.row').count();
  const grew = await until(async () => (await layer.locator('.row').count()) > rows0, 60000);
  say(Boolean(grew), 'subagent updates live', `${rows0} -> ${await layer.locator('.row').count()} rows`);
  await shot('sub');
  // Back.
  const how = BACK[name];
  if (how === 'button') await layer.getByRole('button', { name: 'Back to the parent conversation' }).click();
  else if (how === 'browser') await page.goBack();
  else await layer.getByRole('button', { name: 'Main chat' }).click();
  const gone = await until(async () => (await layer.count()) === 0, 5000);
  say(Boolean(gone), `back (${how}) closes the subagent`);
  await sleep(300);
  const after = await main.evaluate((el) => el.scrollTop);
  say(Math.abs(after - anchor) <= 2, 'main chat at the same scroll position', `${anchor} -> ${after}`);
  say((await page.locator('.agent-input textarea').count()) > 0, 'composer back');
  d.done = async () => {
    const finished = await until(async () => (await page.locator('.tool-sub .sub-working').count()) === 0, 120000);
    say(Boolean(finished), 'working dot gone once the subagent is done');
    // Read the finished subagent again: its reply, with copy + read aloud.
    await openBtn.click();
    const reply = await until(async () => (await layer.getByRole('button', { name: 'Copy the reply' }).count()) > 0, 15000);
    say(Boolean(reply), 'finished subagent: reply with copy');
    await shot('sub-done');
    say(errors.length === 0, 'no page errors', errors.join(' | '));
  };
}

let addr = null;
const opened = [];
try {
  check(Boolean(await until(async () => (await fetch(`${BASE}/api/health`).catch(() => null))?.ok)), `bridge up on :${PORT}`);
  addr = hcJson(
    'run',
    '--bg',
    '--no-parent',
    '--no-notify',
    '--name',
    NAME,
    '--cwd',
    path.join(WORK, 'run'),
    '--',
    'claude',
    '--model',
    'haiku',
    '--allowedTools',
    'Bash(ls:*)',
    'Bash(sleep:*)',
  ).address;
  const ready = await until(() => /❯/.test(screen(addr)) && ['idle', 'done'].includes(word(addr)), 60000);
  if (!check(Boolean(ready), 'claude ready', String(word(addr)))) throw new Error('claude did not start');
  hc('send', addr, LONG);
  const replied = await until(() => ['idle', 'done'].includes(word(addr)) && /\b120\b/.test(screen(addr)), 90000);
  check(Boolean(replied), 'long reply written');
  for (const d of which) opened.push(await open(d, addr));
  hc('send', addr, TASK);
  await Promise.all(opened.map((d) => device(d)));
  await Promise.all(opened.map((d) => d.done?.()));
} catch (e) {
  failed++;
  console.log(`FAIL ${e?.stack ?? e}`);
} finally {
  for (const d of opened) await d.browser.close().catch(() => {});
  bridge.kill('SIGTERM');
  if (addr) {
    try {
      hc('kill', addr);
    } catch {}
    try {
      hc('rm', addr);
    } catch {}
  }
  check(!hcJson('ls').terminals.some((t) => t.name?.startsWith('hm-sub-')), 'no hm-sub-* terminals left');
}
console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
