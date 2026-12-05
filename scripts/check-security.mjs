// Replays SECURITY_AUDIT.md's unauthenticated probes against a running bridge and asserts its "Target state".
//
// usage: node scripts/check-security.mjs [--target http://host:port ...] [--refused host:port ...] [--no-auto-refused]
//          [--token-file path]   (or HERDR_MOBILE_TOKEN; default ~/.config/herdr-mobile/token)
//          [--only clipboard]    (just the GET /api/clipboard probes on each target)
//          [--only archive]      (just the POST /api/archive probes; they never archive anything)
//
// Every --target is probed as an unauthenticated client (app shell, health, API, WebSocket, Host names, cross-site,
// source maps, headers, CORS, time and connection limits). With a token it also signs in once (POST /api/session),
// checks the session works for HTTP and the WebSocket, and signs out again; the token itself is never printed.
// Every --refused address must refuse TCP connections; unless --no-auto-refused, so must every IPv4 address of this
// machine that isn't loopback or Tailscale (Wi-Fi, docker bridges) on each target's port.
// Exit code 0 when everything holds.
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const args = process.argv.slice(2);
const many = (flag) => args.flatMap((a, i) => (a === flag && args[i + 1] ? [args[i + 1]] : []));
const targets = many('--target');
if (targets.length === 0) targets.push('http://127.0.0.1:8787');
const refusedArg = many('--refused');
const only = many('--only')[0] ?? null;
const autoRefused = !args.includes('--no-auto-refused') && !only;
const tokenFile = many('--token-file')[0] ?? path.join(os.homedir(), '.config/herdr-mobile/token');
let token = process.env.HERDR_MOBILE_TOKEN ?? null;
if (!token) {
  try {
    token = fs.readFileSync(tokenFile, 'utf8').trim();
  } catch {
    token = null;
  }
}

const results = [];
const check = (ok, what, detail = '') => {
  results.push({ ok, what });
  console.log(scrub(`${ok ? 'PASS' : 'FAIL'}  ${what}${detail ? `  (${detail})` : ''}`));
};
const scrub = (s) => (token ? String(s).split(token).join('<token>') : String(s));

const MUST_HEADERS = {
  // Pages: default-src 'self'; files shown inline (/api/fs/view): the stricter default-src 'none'.
  'content-security-policy': (v) =>
    (v.includes("default-src 'self'") || v.includes("default-src 'none'")) && v.includes("frame-ancestors 'none'"),
  'x-content-type-options': (v) => v === 'nosniff',
  'x-frame-options': (v) => v === 'DENY',
  'referrer-policy': (v) => v === 'no-referrer',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One request with exactly these headers on its own connection. */
function req(base, pathname, { method = 'GET', headers = {}, body, host, raw = false, headersOnly = false, timeout = 8000 } = {}) {
  const u = new URL(base);
  return new Promise((resolve) => {
    const r = http.request(
      {
        host: u.hostname,
        port: u.port,
        path: pathname,
        method,
        headers: { host: host ?? u.host, ...headers },
        agent: false,
        timeout,
      },
      (res) => {
        // Only the status and headers: hang up before the body (e.g. a zip of a big folder).
        if (headersOnly) {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: '' });
          r.destroy();
          return;
        }
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const all = Buffer.concat(chunks);
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: all.toString('utf8'), ...(raw ? { raw: all } : {}) });
        });
      },
    );
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', (e) => resolve({ status: -1, headers: {}, body: e.message }));
    r.end(body);
  });
}

/** Raw bytes on a fresh connection: what came back and how long until the server closed it. */
function rawExchange(base, write, { wait = 6000, onOpen } = {}) {
  const u = new URL(base);
  return new Promise((resolve) => {
    const t0 = Date.now();
    const s = net.connect({ host: u.hostname, port: Number(u.port) });
    let data = '';
    let done = false;
    const end = (closed) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      s.destroy();
      resolve({ data, ms: Date.now() - t0, closed });
    };
    s.setEncoding('latin1');
    s.on('data', (d) => {
      data += d;
    });
    s.on('connect', () => {
      if (write) s.write(write);
      onOpen?.(s);
    });
    s.on('close', () => end(true));
    s.on('error', () => end(true));
    const timer = setTimeout(() => end(false), wait);
  });
}

function wsTry(base, pathname, headers = {}) {
  const u = new URL(base);
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://${u.host}${pathname}`, { headers, handshakeTimeout: 6000 });
    ws.on('open', () => {
      resolve({ status: 101, headers: {} });
      ws.close();
    });
    ws.on('unexpected-response', (_q, res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, headers: res.headers });
    });
    ws.on('error', (e) => resolve({ status: -1, headers: {}, error: e.message }));
  });
}

function tcpRefused(host, port) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const t = setTimeout(() => {
      s.destroy();
      resolve('timeout');
    }, 3000);
    s.on('connect', () => {
      clearTimeout(t);
      s.destroy();
      resolve('open');
    });
    s.on('error', (e) => {
      clearTimeout(t);
      resolve(e.code === 'ECONNREFUSED' ? 'refused' : e.code);
    });
  });
}

const isLoopback = (h) => h === 'localhost' || h === '::1' || /^127\./.test(h);
const isTailscale = (h) => {
  const m = /^(\d+)\.(\d+)\./.exec(h);
  return Boolean(m && Number(m[1]) === 100 && Number(m[2]) >= 64 && Number(m[2]) <= 127);
};

function headersOk(res, label) {
  const bad = Object.entries(MUST_HEADERS)
    .filter(([k, ok]) => !(typeof res.headers[k] === 'string' && ok(res.headers[k])))
    .map(([k]) => k);
  const cors = Object.keys(res.headers).filter((k) => k.startsWith('access-control-'));
  check(bad.length === 0, `${label}: security headers`, bad.length ? `missing ${bad.join(', ')}` : '');
  check(cors.length === 0, `${label}: no CORS headers`, cors.join(', '));
}

function rawHeadersOk(raw, label) {
  const head = raw.split('\r\n\r\n')[0].toLowerCase();
  const bad = Object.keys(MUST_HEADERS).filter((k) => !head.includes(`\r\n${k}:`));
  check(bad.length === 0, `${label}: security headers`, bad.length ? `missing ${bad.join(', ')}` : '');
  check(!/fastify|fst_/i.test(raw), `${label}: doesn't name the framework`);
}

/** The file browser with a session: works, but never shows or sends the bridge's own secrets, and no /proc. */
async function fileChecks(get, cookie, T) {
  const q = encodeURIComponent;
  const secrets = path.join(os.homedir(), '.config/herdr-mobile');
  const home = await get('/api/fs/list?path=~', { headers: { cookie } });
  check(home.status === 200 && home.body.includes('"kind":"dir"'), T('with the session: /api/fs/list of ~ 200'), `HTTP ${home.status}`);
  const conf = await get(`/api/fs/list?hidden=1&path=${q('~/.config')}`, { headers: { cookie } });
  check(conf.status !== 200 || !conf.body.includes('"name":"herdr-mobile"'), T("~/.config listing leaves the bridge's secrets folder out"));
  for (const p of [secrets, '~/.config/herdr-mobile', '~/.config/herdr-mobile/', '~/.config/./herdr-mobile/../herdr-mobile']) {
    const r = await get(`/api/fs/list?path=${q(p)}`, { headers: { cookie } });
    check(r.status === 403, T(`with the session: list ${p}: 403`), `HTTP ${r.status}`);
  }
  for (const f of ['token', 'sessions.json', 'env']) {
    const r = await get(`/api/fs/download?path=${q(path.join(secrets, f))}`, { headers: { cookie } });
    check(
      r.status === 403 && (!token || !r.body.includes(token)),
      T(`with the session: download ~/.config/herdr-mobile/${f}: 403`),
      `HTTP ${r.status}`,
    );
  }
  for (const p of ['/proc/self/environ', `/proc/${'self'}/cmdline`, '/dev/zero']) {
    const r = await get(`/api/fs/download?path=${q(p)}`, { headers: { cookie } });
    check(r.status === 400 && (!token || !r.body.includes(token)), T(`with the session: download ${p}: 400`), `HTTP ${r.status}`);
  }
  const cross = await get('/api/fs/list?path=~', { headers: { cookie, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' } });
  check(cross.status === 403, T('with the session: cross-site /api/fs/list: 403'), `HTTP ${cross.status}`);
  const crossDl = await get('/api/fs/download?path=%2Fetc%2Fhostname', {
    headers: { cookie, 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate' },
  });
  check(crossDl.status === 403, T('with the session: same-site (other port) download: 403'), `HTTP ${crossDl.status}`);
  const host = await get('/api/fs/download?path=%2Fetc%2Fhostname', { headers: { cookie } });
  check(
    host.status === 200 &&
      host.headers['content-type'] === 'application/octet-stream' &&
      /^attachment; filename="hostname"; filename\*=UTF-8''hostname$/.test(String(host.headers['content-disposition'])) &&
      host.headers['x-content-type-options'] === 'nosniff',
    T('with the session: download /etc/hostname as an attachment (octet-stream, nosniff)'),
    `HTTP ${host.status} ${host.headers['content-type']}`,
  );
  await viewChecks(get, cookie, T, secrets);
  await zipChecks(get, cookie, T, secrets);
  await uploadChecks(get, cookie, T, secrets);
}

/** A folder in the repo's .test-tmp for the upload checks (made and removed by them). */
const uploadDir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '.test-tmp', 'check-security-upload');
const uploadUrl = (dir, name) => `/api/fs/upload?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}`;
const octet = { 'content-type': 'application/octet-stream' };

/**
 * Uploads with a session (tiny bodies): never into the secrets folder (any spelling, or a link to it), never into
 * /proc /sys /dev, other sites refused; a real upload into a .test-tmp folder lands byte for byte, a second one with
 * the same name is numbered. Everything made is removed.
 */
async function uploadChecks(get, cookie, T, secrets) {
  const probeName = 'hm-check-security-upload.txt';
  const planted = () => [probeName, 'hm-check-security-upload (1).txt'].filter((n) => fs.existsSync(path.join(secrets, n)));
  fs.rmSync(uploadDir, { recursive: true, force: true });
  fs.mkdirSync(uploadDir, { recursive: true });
  fs.symlinkSync(secrets, path.join(uploadDir, 'cfg-link'));
  try {
    for (const d of [secrets, '~/.config/herdr-mobile', '~/.config/./herdr-mobile/../herdr-mobile', path.join(uploadDir, 'cfg-link')]) {
      const r = await get(uploadUrl(d, probeName), { method: 'POST', headers: { cookie, ...octet }, body: 'x' });
      check(r.status === 403, T(`with the session: upload into ${d.replace(uploadDir, '.test-tmp/…')}: 403`), `HTTP ${r.status}`);
    }
    check(planted().length === 0, T('with the session: nothing was written into the secrets folder'));
    for (const d of ['/proc', '/sys', '/dev']) {
      const r = await get(uploadUrl(d, probeName), { method: 'POST', headers: { cookie, ...octet }, body: 'x' });
      check(r.status === 400, T(`with the session: upload into ${d}: 400`), `HTTP ${r.status}`);
    }
    for (const h of [
      { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' },
      { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate' },
      { origin: 'http://evil.example' },
    ]) {
      const r = await get(uploadUrl(uploadDir, 'cross.txt'), { method: 'POST', headers: { cookie, ...octet, ...h }, body: 'x' });
      check(r.status === 403, T(`with the session: upload with ${JSON.stringify(h)}: 403`), `HTTP ${r.status}`);
    }
    check(!fs.existsSync(path.join(uploadDir, 'cross.txt')), T('with the session: refused cross-site uploads wrote nothing'));
    const bad = await get(uploadUrl(uploadDir, '..'), { method: 'POST', headers: { cookie, ...octet }, body: 'x' });
    check(bad.status === 400, T('with the session: upload named "..": 400'), `HTTP ${bad.status}`);
    const one = await get(uploadUrl(uploadDir, '../hello.txt'), { method: 'POST', headers: { cookie, ...octet }, body: 'hello upload' });
    const two = await get(uploadUrl(uploadDir, 'hello.txt'), { method: 'POST', headers: { cookie, ...octet }, body: 'second' });
    const read = (n) => {
      try {
        return fs.readFileSync(path.join(uploadDir, n), 'utf8');
      } catch {
        return null;
      }
    };
    check(
      one.status === 201 && JSON.parse(one.body).name === 'hello.txt' && read('hello.txt') === 'hello upload',
      T('with the session: upload into .test-tmp lands byte for byte (path parts in the name dropped)'),
      `HTTP ${one.status}`,
    );
    check(
      two.status === 201 &&
        JSON.parse(two.body).name === 'hello (1).txt' &&
        read('hello (1).txt') === 'second' &&
        read('hello.txt') === 'hello upload',
      T('with the session: a second upload with the same name is "hello (1).txt" (never overwrites)'),
      `HTTP ${two.status}`,
    );
    check(
      fs.readdirSync(uploadDir).every((n) => !n.includes('.upload-')),
      T('with the session: no temp files left behind'),
    );
  } finally {
    fs.rmSync(uploadDir, { recursive: true, force: true });
  }
}

/**
 * Folder zips with a session: the secrets folder (any spelling) and its files refused for the count and the zip;
 * other sites refused. There is no size limit, so a zip of ~/.config would stream gigabytes: only its headers are
 * checked (then the connection is dropped), and the secrets exclusion is checked on a small fixture folder in the
 * repo's .test-tmp holding links to the secrets folder and the token (never followed, so never in the zip).
 */
async function zipChecks(get, cookie, T, secrets) {
  const q = encodeURIComponent;
  for (const p of [secrets, '~/.config/herdr-mobile', '~/.config/herdr-mobile/', '~/.config/./herdr-mobile/../herdr-mobile']) {
    for (const route of ['/api/fs/zip/plan', '/api/fs/zip']) {
      const r = await get(`${route}?path=${q(p)}`, { headers: { cookie } });
      check(r.status === 403 && (!token || !r.body.includes(token)), T(`with the session: ${route} of ${p}: 403`), `HTTP ${r.status}`);
    }
  }
  const tokenFile = await get(`/api/fs/zip?path=${q(path.join(secrets, 'token'))}`, { headers: { cookie } });
  check(tokenFile.status === 403, T('with the session: zip of ~/.config/herdr-mobile/token: 403'), `HTTP ${tokenFile.status}`);
  for (const p of ['/proc', '/proc/self', '/dev', '/sys']) {
    const r = await get(`/api/fs/zip?path=${q(p)}`, { headers: { cookie } });
    check(r.status === 400, T(`with the session: zip of ${p}: 400`), `HTTP ${r.status}`);
  }
  for (const route of ['/api/fs/zip/plan', '/api/fs/zip']) {
    const cross = await get(`${route}?path=${q('~/.config')}`, {
      headers: { cookie, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
    });
    check(cross.status === 403, T(`with the session: cross-site ${route}: 403`), `HTTP ${cross.status}`);
    const same = await get(`${route}?path=${q('~/.config')}`, {
      headers: { cookie, 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate' },
    });
    check(same.status === 403, T(`with the session: same-site (other port) ${route}: 403`), `HTTP ${same.status}`);
  }
  const plan = await get(`/api/fs/zip/plan?path=${q('~/.config')}`, { headers: { cookie } });
  check(
    plan.status === 200 && plan.body.includes('"kind":"zip-plan"'),
    T('with the session: count of ~/.config: 200'),
    `HTTP ${plan.status}`,
  );
  check(!/"max(Bytes|Files)"/.test(plan.body), T('with the session: the count names no size limit'));
  // No size limit: the zip of ~/.config starts (200, application/zip); hang up after the headers.
  const big = await get(`/api/fs/zip?path=${q('~/.config')}`, { headers: { cookie }, headersOnly: true, timeout: 120_000 });
  check(
    big.status === 200 &&
      big.headers['content-type'] === 'application/zip' &&
      /^attachment; /.test(String(big.headers['content-disposition'])),
    T('with the session: zip of ~/.config starts streaming (no 413; connection dropped after the headers)'),
    `HTTP ${big.status}`,
  );
  // The one-zip-per-device slot frees when the client goes away.
  await sleep(500);
  const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '.test-tmp', 'check-security-zip');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
  fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'world');
  fs.symlinkSync(secrets, path.join(dir, 'cfg'));
  fs.symlinkSync(path.join(secrets, 'token'), path.join(dir, 'sub', 'token'));
  try {
    const zip = await get(`/api/fs/zip?path=${q(dir)}`, { headers: { cookie }, raw: true });
    const body = zip.raw ?? Buffer.alloc(0);
    const names = zipNames(body);
    const expected = ['check-security-zip/_skipped.txt', 'check-security-zip/a.txt', 'check-security-zip/sub/b.txt'];
    check(
      zip.status === 200 &&
        JSON.stringify([...names].sort()) === JSON.stringify(expected) &&
        (!token || !body.includes(token)) &&
        !body.includes('HERDR_MOBILE_TOKEN'),
      T('with the session: zip of a folder with links to the secrets folder and token: neither in the zip, no token bytes'),
      `HTTP ${zip.status}, ${names.length} entries`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const etc = await get(`/api/fs/zip/plan?path=${q('/etc/ssl')}`, { headers: { cookie } });
  check(etc.status === 200, T('with the session: count of /etc/ssl: 200'), `HTTP ${etc.status}`);
}

/** The entry names in a zip's central directory. */
function zipNames(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) return [];
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const out = [];
  for (let i = 0; i < count && at + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) break;
    const n = buf.readUInt16LE(at + 28);
    out.push(buf.subarray(at + 46, at + 46 + n).toString('utf8'));
    at += 46 + n + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return out;
}

/**
 * The viewer endpoint with a session: inline only for allowlisted, sniffed files, sandboxed; HTML and SVG (also
 * renamed to .png) never inline; code only as plain text, binaries renamed to code refused; the bridge's
 * secrets refused. Fixture files go to the repo's .test-tmp.
 */
async function viewChecks(get, cookie, T, secrets) {
  const q = encodeURIComponent;
  const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '.test-tmp', 'check-security-view');
  fs.mkdirSync(dir, { recursive: true });
  const page = '<!doctype html><script>alert(1)</script>';
  const files = {
    'page.html': page,
    'logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    'page.png': page,
    'page.md.html': page,
    'pic.png': Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
    'page.py': page,
    'bin.py': Buffer.from('7f454c46020101000000', 'hex'),
    '.env': 'SECRET=1\n',
  };
  for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), c);
  for (const n of ['page.html', 'logo.svg', 'page.png', 'page.md.html', 'bin.py', '.env']) {
    const r = await get(`/api/fs/view?path=${q(path.join(dir, n))}`, { headers: { cookie } });
    check(
      r.status === 415 && /^application\/json/.test(String(r.headers['content-type'])) && !r.body.includes('<script'),
      T(`with the session: view ${n}: 415 (never inline)`),
      `HTTP ${r.status} ${r.headers['content-type']}`,
    );
  }
  // Code and text (also a page saved as .py, or a text file with no extension) only ever go out as plain text.
  for (const p of [path.join(dir, 'page.py'), '/etc/hostname']) {
    const r = await get(`/api/fs/view?path=${q(p)}`, { headers: { cookie } });
    check(
      r.status === 200 &&
        r.headers['content-type'] === 'text/plain; charset=utf-8' &&
        r.headers['x-content-type-options'] === 'nosniff' &&
        /^sandbox; default-src 'none'/.test(String(r.headers['content-security-policy'])) &&
        r.headers['cache-control'] === 'no-store',
      T(`with the session: view ${path.basename(p)}: plain text only (nosniff, sandbox CSP, no-store)`),
      `HTTP ${r.status} ${r.headers['content-type']} ${r.headers['content-security-policy']}`,
    );
  }
  const png = await get(`/api/fs/view?path=${q(path.join(dir, 'pic.png'))}`, { headers: { cookie } });
  check(
    png.status === 200 &&
      png.headers['content-type'] === 'image/png' &&
      /^inline; filename="pic.png"/.test(String(png.headers['content-disposition'])) &&
      png.headers['x-content-type-options'] === 'nosniff' &&
      /^sandbox; default-src 'none'/.test(String(png.headers['content-security-policy'])) &&
      png.headers['cache-control'] === 'no-store',
    T('with the session: view a .png inline (image/png, nosniff, sandbox CSP, no-store)'),
    `HTTP ${png.status} ${png.headers['content-type']} ${png.headers['content-security-policy']}`,
  );
  for (const f of ['token', 'sessions.json', 'env']) {
    const r = await get(`/api/fs/view?path=${q(path.join(secrets, f))}`, { headers: { cookie } });
    check(
      r.status === 403 && (!token || !r.body.includes(token)),
      T(`with the session: view ~/.config/herdr-mobile/${f}: 403`),
      `HTTP ${r.status}`,
    );
  }
  const cross = await get(`/api/fs/view?path=${q(path.join(dir, 'pic.png'))}`, {
    headers: { cookie, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' },
  });
  check(cross.status === 403, T('with the session: cross-site view: 403'), `HTTP ${cross.status}`);
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * GET /api/clipboard: 401 without a session, 403 cross-site (with or without one); with the session it answers
 * (200, or 503 when the laptop's clipboard can't be read), no-store. Only the byte count is printed, never the text.
 */
async function clipboardChecks(get, T, cookie) {
  if (!cookie) {
    const r = await get('/api/clipboard');
    check(r.status === 401 && !r.body.includes('"text"'), T('GET /api/clipboard without a session: 401'), `HTTP ${r.status}`);
    for (const headers of [
      { origin: 'http://evil.example', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' },
      { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' },
    ]) {
      const x = await get('/api/clipboard', { headers });
      check(x.status === 403, T(`cross-site GET /api/clipboard (${headers['sec-fetch-mode']}): 403`), `HTTP ${x.status}`);
    }
    return;
  }
  for (const headers of [
    { cookie, origin: 'http://evil.example', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' },
    { cookie, 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' },
  ]) {
    const x = await get('/api/clipboard', { headers });
    check(
      x.status === 403 && !x.body.includes('"text"'),
      T(`with the session: ${headers['sec-fetch-site']} GET /api/clipboard: 403`),
      `HTTP ${x.status}`,
    );
  }
  const r = await get('/api/clipboard', { headers: { cookie } });
  let body = {};
  try {
    body = JSON.parse(r.body);
  } catch {}
  const what =
    'text' in body ? `text, ${body.bytes} bytes${body.truncated ? ', truncated' : ''}` : body.empty ? 'empty' : `error: ${body.error}`;
  check(
    (r.status === 200 || r.status === 503) && r.headers['cache-control'] === 'no-store',
    T('with the session: GET /api/clipboard answers (no-store)'),
    `HTTP ${r.status}, ${what}`,
  );
}

/**
 * POST /api/archive: 401 without a session, 403 cross-site (with or without one), 415 for a non-JSON body, 400 for a
 * bad one, 404 for an id that doesn't exist. Never sends a real id, so nothing is ever archived.
 */
async function archiveChecks(get, T, cookie) {
  const body = JSON.stringify({ kind: 'space', id: 'hm-security-probe', archived: true });
  const json = { 'content-type': 'application/json' };
  if (!cookie) {
    const r = await get('/api/archive', { method: 'POST', headers: json, body });
    check(r.status === 401, T('POST /api/archive without a session: 401'), `HTTP ${r.status}`);
    for (const headers of [
      { ...json, origin: 'http://evil.example', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' },
      { 'content-type': 'text/plain', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' },
    ]) {
      const x = await get('/api/archive', { method: 'POST', headers, body });
      check(x.status === 403, T(`cross-site POST /api/archive (${headers['sec-fetch-mode']}): 403`), `HTTP ${x.status}`);
    }
    return;
  }
  for (const headers of [
    { cookie, ...json, origin: 'http://evil.example', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' },
    { cookie, 'content-type': 'text/plain', 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors' },
  ]) {
    const x = await get('/api/archive', { method: 'POST', headers, body });
    check(x.status === 403, T(`with the session: ${headers['sec-fetch-site']} POST /api/archive: 403`), `HTTP ${x.status}`);
  }
  const plain = await get('/api/archive', { method: 'POST', headers: { cookie, 'content-type': 'text/plain' }, body });
  check(plain.status === 415, T('with the session: non-JSON POST /api/archive: 415'), `HTTP ${plain.status}`);
  const bad = await get('/api/archive', { method: 'POST', headers: { cookie, ...json }, body: '{"kind":"tab","id":"x","archived":1}' });
  check(bad.status === 400, T('with the session: malformed POST /api/archive: 400'), `HTTP ${bad.status}`);
  const gone = await get('/api/archive', { method: 'POST', headers: { cookie, ...json }, body });
  check(
    gone.status === 404 && gone.headers['cache-control'] === 'no-store',
    T('with the session: POST /api/archive for an id that does not exist: 404 (no-store)'),
    `HTTP ${gone.status}`,
  );
}

async function signInOnce(get) {
  const ok = await get('/api/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'check-security script' },
    body: JSON.stringify({ token }),
  });
  return ((ok.headers['set-cookie'] ?? []).find((c) => c.startsWith('hm_session=')) ?? '').split(';')[0] || null;
}

async function probe(base) {
  const u = new URL(base);
  const loop = isLoopback(u.hostname);
  const T = (s) => `[${u.host}] ${s}`;
  console.log(`\n== ${u.host} (${loop ? 'loopback' : isTailscale(u.hostname) ? 'Tailscale' : 'network'}) ==`);
  const all = [];
  const get = async (p, o) => {
    const r = await req(base, p, o);
    all.push([p, r]);
    return r;
  };
  if (only === 'clipboard' || only === 'archive') {
    const checks = only === 'clipboard' ? clipboardChecks : archiveChecks;
    await checks(get, T, null);
    const cookie = token ? await signInOnce(get) : null;
    if (cookie) {
      await checks(get, T, cookie);
      check((await get('/api/session', { method: 'DELETE', headers: { cookie } })).status === 200, T('signed out again'));
    }
    for (const [p, r] of all) headersOk(r, T(`${r.status} ${p}`));
    return;
  }

  // --- reachable, app shell public ---
  const index = await get('/');
  check(index.status === 200 && index.body.includes('<div id="root"'), T('GET / serves the app shell'), `HTTP ${index.status}`);
  if (index.status !== 200) return;
  check((await get('/index.html')).status === 200, T('GET /index.html'));
  const assets = [...index.body.matchAll(/(?:src|href)="(\/assets\/[^"]+\.(?:js|css))"/g)].map((m) => m[1]);
  check(assets.length > 0, T('index.html names its assets'), assets.join(' '));
  for (const a of assets) {
    const r = await get(a);
    check(r.status === 200, T(`GET ${a}`), `HTTP ${r.status}`);
    const cc = String(r.headers['cache-control'] ?? '');
    check(loop || isTailscale(u.hostname) ? true : !cc.includes('immutable'), T(`${a}: no long cache on a cleartext network`), cc);
  }
  const manifest = await get('/manifest.webmanifest');
  check(manifest.status === 200, T('GET /manifest.webmanifest'));
  for (const icon of (JSON.parse(manifest.body || '{}').icons ?? []).map((i) => i.src)) {
    check((await get(icon)).status === 200, T(`GET ${icon}`));
  }
  check((await get('/sw.js')).status === 200, T('GET /sw.js'));
  check((await get('/app/apple-touch-icon.png')).status === 200, T('GET /app/apple-touch-icon.png'));
  const js = assets.find((a) => a.endsWith('.js'));
  const main = js ? (await req(base, js)).body : '';
  const sound = /\/sounds\/[\w.-]+\.mp3/.exec(main)?.[0];
  if (sound) check((await get(sound)).status === 200, T(`GET ${sound}`));
  const iconRef = /\/icons\/[\w.-]+\.(?:svg|png)/.exec(main)?.[0];
  if (iconRef) check((await get(iconRef)).status === 200, T(`GET ${iconRef}`));

  // --- no source maps by any spelling (N4) ---
  for (const a of assets) {
    for (const p of [
      `${a}.map`,
      `${a}.map/`,
      `${a}.map//`,
      `${a}.map/.`,
      `${a}%2Emap`,
      `${a}.map%2F`,
      `${a}.MAP`,
      `${a.replace('/assets/', '/assets//')}.map`,
      `${a}/`,
    ]) {
      const r = await get(p);
      check(r.status === 404 && !r.body.includes('sourcesContent'), T(`no source map at ${p}`), `HTTP ${r.status}`);
    }
  }

  // --- health (N5) ---
  const health = await get('/api/health');
  check(health.status === 200 && health.body === '{"ok":true}', T('GET /api/health is exactly {"ok":true}'), health.body);

  // --- everything else needs a session (N2) ---
  for (const [p, o] of [
    ['/api/world', {}],
    ['/api/session', {}],
    ['/api/sessions', {}],
    ['/api/new-space', {}],
    ['/api/folders?path=~', {}],
    ['/api/spaces', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"folder":"~"}' }],
    [`/api/spaces/sp${'0'.repeat(32)}/sessions`, {}],
    [
      `/api/spaces/sp${'0'.repeat(32)}/tabs`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"start":{"kind":"shell"}}' },
    ],
    ['/api/sessions', { method: 'DELETE' }],
    ['/api/diag', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"info":{}}' }],
    ['/api/fs/list?path=~', {}],
    ['/api/fs/list?path=%2F', {}],
    ['/api/fs/download?path=%2Fetc%2Fhostname', {}],
    ['/api/fs/view?path=%2Fetc%2Fhostname', {}],
    ['/api/fs/zip/plan?path=~', {}],
    ['/api/fs/zip?path=~', {}],
    [uploadUrl(uploadDir, 'unauth.txt'), { method: 'POST', headers: octet, body: 'x' }],
    // Screen lock: text/plain, so even a broken guard could never reach the laptop's real screen (the route wants JSON).
    ['/api/screen/lock', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }],
    ['/api/screen/unlock', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }],
    ['/api/clipboard', {}],
    ['/api/nope', {}],
  ]) {
    const r = await get(p, o);
    check(r.status === 401, T(`${o.method ?? 'GET'} ${p} without a session: 401`), `HTTP ${r.status}`);
  }
  check((await get('/api/world?token=x')).status === 401, T('?token= on the API never signs in'));
  const old = await get('/?token=x');
  check(
    old.status === 302 && !old.headers['set-cookie'],
    T('an old ?token= link is only redirected away (no cookie)'),
    `HTTP ${old.status}`,
  );
  if (token) {
    check((await get(`/api/world?token=${encodeURIComponent(token)}`)).status === 401, T('the real token in ?token= is refused'));
    const viaBearer = await get('/api/world', { headers: { authorization: `Bearer ${token}` } });
    if (!loop)
      check(viaBearer.status === 401, T('the real token as a bearer header is refused over the network'), `HTTP ${viaBearer.status}`);
    else check(viaBearer.status === 200, T('the token as a bearer header works for local tools on loopback'), `HTTP ${viaBearer.status}`);
    const diagBearer = await get('/api/diag', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{"info":{}}',
    });
    check(
      diagBearer.status === 401,
      T('POST /api/diag takes a device session only (the token as a bearer: 401)'),
      `HTTP ${diagBearer.status}`,
    );
  }
  check((await wsTry(base, '/ws')).status === 401, T('WebSocket without a session: 401 before the upgrade'));
  check((await wsTry(base, '/ws?token=x')).status === 401, T('WebSocket with ?token=: 401'));
  if (token) {
    check((await wsTry(base, `/ws?token=${encodeURIComponent(token)}`)).status === 401, T('WebSocket with the real token in the URL: 401'));
    check(
      (await wsTry(base, '/ws', { authorization: `Bearer ${token}` })).status === 401,
      T('WebSocket with the token as a bearer header: 401'),
    );
  }

  // --- other sites' pages: 403, never counted (N7) ---
  check(
    (await get('/api/world', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' } })).status === 403,
    T('cross-site API request: 403'),
  );
  for (const p of [
    '/api/fs/list?path=~',
    '/api/fs/download?path=%2Fetc%2Fhostname',
    '/api/fs/view?path=%2Fetc%2Fhostname',
    '/api/fs/zip/plan?path=~',
    '/api/fs/zip?path=~',
  ]) {
    const r = await get(p, { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
    check(r.status === 403, T(`cross-site ${p.split('?')[0]}: 403`), `HTTP ${r.status}`);
  }
  {
    const r = await get(uploadUrl(uploadDir, 'cross.txt'), {
      method: 'POST',
      headers: { ...octet, origin: 'http://evil.example', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' },
      body: 'x',
    });
    check(r.status === 403, T('cross-site POST /api/fs/upload: 403'), `HTTP ${r.status}`);
  }
  for (let i = 0; i < 3; i++) {
    const r = await get('/api/session', {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        origin: 'http://evil.example',
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
      body: '{"token":"x"}',
    });
    check(r.status === 403, T(`cross-site form POST to /api/session: 403 (${i + 1})`), `HTTP ${r.status}`);
  }
  for (const a of ['lock', 'unlock']) {
    const r = await get(`/api/screen/${a}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', origin: 'http://evil.example', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' },
      body: '{}',
    });
    check(r.status === 403, T(`cross-site POST /api/screen/${a}: 403`), `HTTP ${r.status}`);
  }
  await clipboardChecks(get, T, null);
  await archiveChecks(get, T, null);
  check((await wsTry(base, '/ws', { origin: 'http://evil.example' })).status === 403, T('cross-site WebSocket: 403'));
  const pre = await get('/api/world', {
    method: 'OPTIONS',
    headers: { origin: 'http://evil.example', 'access-control-request-method': 'GET' },
  });
  check(pre.status === 403, T('CORS preflight from another origin: 403'), `HTTP ${pre.status}`);

  // --- Host names (N6) ---
  const hosts = [
    'evil.example',
    'evil.ts.net',
    'attacker.localhost',
    os.hostname(),
    `${os.hostname()}.local`,
    `${u.hostname}:1`,
    '192.0.2.10',
  ];
  if (!loop) hosts.push(`localhost:${u.port}`, `127.0.0.1:${u.port}`);
  for (const h of hosts) {
    const host = h.includes(':') ? h : `${h}:${u.port}`;
    const r = await get('/api/health', { host });
    check(r.status === 421, T(`Host ${host}: 421`), `HTTP ${r.status}`);
  }
  check((await wsTry(base, '/ws', { host: `evil.ts.net:${u.port}` })).status === 421, T('WebSocket with an unknown Host: 421'));

  // --- sign-in: wrong token is a counted failure, right token makes a session (then signed out) ---
  const wrong = await get('/api/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"token":"not-the-token-not-the-token-not-the-tok"}',
  });
  check(wrong.status === 401, T('a wrong token at POST /api/session: 401'), `HTTP ${wrong.status}`);
  check(
    (
      await get('/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '5000' },
        body: 'x'.repeat(5000),
      })
    ).status === 413,
    T('an oversized sign-in body: 413'),
  );
  if (token) {
    const ok = await get('/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'check-security script' },
      body: JSON.stringify({ token }),
    });
    const set = (ok.headers['set-cookie'] ?? []).find((c) => c.startsWith('hm_session=')) ?? '';
    check(ok.status === 201, T('the token at POST /api/session: 201'), `HTTP ${ok.status}`);
    check(
      /HttpOnly/.test(set) && /SameSite=Strict/.test(set) && !set.includes(token),
      T('session cookie: HttpOnly, SameSite=Strict, not the token'),
    );
    const cookie = set.split(';')[0];
    if (cookie) {
      check((await get('/api/world', { headers: { cookie } })).status === 200, T('with the session: /api/world 200'));
      const full = await get('/api/health', { headers: { cookie } });
      check(full.body.includes('"core"'), T('with the session: full health'));
      check((await wsTry(base, '/ws', { cookie })).status === 101, T('with the session: WebSocket 101'));
      // Never JSON here: the route refuses anything else (415) before it could touch the real screen.
      for (const a of ['lock', 'unlock']) {
        const headers = { cookie, 'content-type': 'text/plain', origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' };
        const r = await get(`/api/screen/${a}`, { method: 'POST', headers, body: '{}' });
        check(r.status === 403, T(`with the session: cross-site POST /api/screen/${a}: 403`), `HTTP ${r.status}`);
        const plain = await get(`/api/screen/${a}`, { method: 'POST', headers: { cookie, 'content-type': 'text/plain' }, body: '{}' });
        check([415, 404].includes(plain.status), T(`with the session: non-JSON POST /api/screen/${a}: refused`), `HTTP ${plain.status}`);
      }
      await fileChecks(get, cookie, T);
      await clipboardChecks(get, T, cookie);
      await archiveChecks(get, T, cookie);
      const out = await get('/api/session', { method: 'DELETE', headers: { cookie } });
      check(out.status === 200, T('signed out again'));
      check((await get('/api/world', { headers: { cookie } })).status === 401, T('the signed-out session no longer works'));
    }
  }

  // --- errors carry the headers (Info) ---
  for (const [p, r] of all) headersOk(r, T(`${r.status} ${p}`));
  const bad = await rawExchange(base, `GET /% HTTP/1.1\r\nHost: ${u.host}\r\n\r\n`, { wait: 3000 });
  check(/^HTTP\/1\.1 400/.test(bad.data), T('GET /%: 400'), bad.data.slice(0, 20));
  rawHeadersOk(bad.data, T('GET /%'));
  const garbage = await rawExchange(base, 'GARBAGE\r\n\r\n', { wait: 3000 });
  check(/^HTTP\/1\.1 400/.test(garbage.data), T('malformed request: 400'), garbage.data.slice(0, 20));
  rawHeadersOk(garbage.data, T('malformed request'));
  const wsRaw = await rawExchange(
    base,
    `GET /ws HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    { wait: 4000 },
  );
  check(/^HTTP\/1\.1 401/.test(wsRaw.data) && wsRaw.closed, T('WebSocket refusal is complete and closes'), wsRaw.data.slice(0, 20));
  rawHeadersOk(wsRaw.data, T('WebSocket 401'));

  // --- time limits (N3): silent, dripping and big-body clients ---
  const silent = await rawExchange(base, '', { wait: 20_000 });
  check(silent.closed && silent.ms <= 15_500, T('a silent connection is closed within ~10-15 s'), `${silent.ms} ms`);
  const drip = await rawExchange(base, 'GET / HTTP/1.1\r\n', {
    wait: 25_000,
    onOpen: (s) => {
      const t = setInterval(() => s.writable && s.write('X-Drip: 1\r\n'), 1000);
      s.on('close', () => clearInterval(t));
    },
  });
  check(drip.closed && drip.ms <= 15_500, T('headers dripped slowly: closed within ~10-15 s'), `${drip.ms} ms`);
  const big = await rawExchange(
    base,
    `POST /api/spaces HTTP/1.1\r\nHost: ${u.host}\r\nContent-Type: application/json\r\nContent-Length: 100000000\r\n\r\n`,
    {
      wait: 10_000,
      onOpen: (s) => {
        const t = setInterval(() => s.writable && s.write('x'.repeat(1024)), 100);
        s.on('close', () => clearInterval(t));
      },
    },
  );
  check(
    /^HTTP\/1\.1 413/.test(big.data) && big.closed && big.ms < 3000,
    T('declared 100 MB body without a session: 413 and closed at once'),
    `${big.data.slice(0, 12)} ${big.ms} ms`,
  );

  // --- connection cap per peer (network listeners only; this machine's own loopback isn't limited) ---
  if (!loop) {
    const socks = [];
    let refused = 0;
    for (let i = 0; i < 40; i++) {
      const s = net.connect({ host: u.hostname, port: Number(u.port) });
      s.on('error', () => {});
      s.on('close', () => refused++);
      socks.push(s);
    }
    await sleep(1000);
    const held = socks.filter((s) => !s.destroyed && s.readyState === 'open').length;
    for (const s of socks) s.destroy();
    check(held <= 32 && refused >= 8, T('at most 32 connections per peer'), `${held} held, ${refused} closed`);
    await sleep(500);
  }
}

for (const t of targets) await probe(t);

// --- nothing on the Wi-Fi, docker bridges or other networks (N1) ---
const ports = [...new Set(targets.map((t) => Number(new URL(t).port)))];
const refused = refusedArg.map((x) => {
  const i = x.lastIndexOf(':');
  return { host: x.slice(0, i), port: Number(x.slice(i + 1)) };
});
if (autoRefused) {
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal || isTailscale(a.address)) continue;
      for (const port of ports)
        if (!refused.some((r) => r.host === a.address && r.port === port)) refused.push({ host: a.address, port, name });
    }
  }
}
if (refused.length) console.log('\n== must refuse ==');
for (const r of refused) {
  const v = await tcpRefused(r.host, r.port);
  check(v === 'refused', `${r.host}:${r.port}${r.name ? ` (${r.name})` : ''} refuses connections`, v);
}

if (only && !['clipboard', 'archive'].includes(only)) check(false, `--only ${only}: unknown (clipboard, archive)`);
const failed = results.filter((r) => !r.ok);
console.log(`\n${failed.length === 0 ? 'ALL PASS' : 'FAILED'}: ${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) for (const f of failed) console.log(`  failed: ${scrub(f.what)}`);
process.exit(failed.length ? 1 : 0);
