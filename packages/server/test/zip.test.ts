// Folder zips: the count (plan), git-ignored files, secrets, links, special files, unreadable files, Zip64, headers.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';
import type { FsZipPlan } from '@herdr-mobile/protocol';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileBrowser } from '../src/files/browse.js';
import { walkFolder, zipFolder } from '../src/files/folder.js';
import { type ZipSource, zipStream } from '../src/files/zipfile.js';
import { registerFileRoutes } from '../src/transport/files.js';
import { startBridge } from './helpers/bridge.js';
import { rmDir, tmpDir } from './helpers/tmp.js';

let dir = '';
let home = '';
let cfg = '';
let diag = '';
let browser: FileBrowser;

beforeEach(() => {
  dir = fs.realpathSync(tmpDir('zip'));
  home = path.join(dir, 'home');
  cfg = path.join(home, '.config', 'herdr-mobile');
  diag = path.join(home, '.local', 'state', 'diag.jsonl');
  fs.mkdirSync(cfg, { recursive: true });
  fs.mkdirSync(path.dirname(diag), { recursive: true });
  fs.writeFileSync(path.join(cfg, 'token'), 'secret-token');
  fs.writeFileSync(path.join(cfg, 'env'), 'HERDR_MOBILE_TOKEN=secret-token');
  fs.writeFileSync(diag, '{"device":"secret-device"}');
  fs.mkdirSync(path.join(home, 'proj', 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(home, 'proj', 'a.txt'), 'hello');
  fs.writeFileSync(path.join(home, 'proj', 'src', 'b.ts'), 'export const b = 1;\n'.repeat(50));
  fs.writeFileSync(path.join(home, 'proj', 'src', 'deep', 'c.bin'), Buffer.from([0, 1, 2, 3]));
  fs.writeFileSync(path.join(home, 'proj', '.hidden'), 'dot');
  fs.writeFileSync(path.join(home, 'proj', 'empty.txt'), '');
  browser = new FileBrowser({ home, privateDirs: [cfg], privateFiles: [diag] });
});
afterEach(() => {
  try {
    fs.chmodSync(path.join(home, 'proj', 'locked.txt'), 0o644);
  } catch {}
  rmDir(dir);
});

interface CentralEntry {
  name: string;
  method: number;
  crc: number;
  csize: number;
  usize: number;
  offset: number;
  needed: number;
  /** Has a Zip64 extra field. */
  zip64: boolean;
}

/**
 * The central directory of a zip whose last bytes are `tail` (starting at `tailAt` in the file), Zip64 included:
 * the Zip64 end record when the end record says so, and each entry's Zip64 extra field for values at 0xFFFFFFFF.
 */
function centralOf(tail: Buffer, tailAt = 0): { entries: CentralEntry[]; zip64End: boolean } {
  const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(end).toBeGreaterThanOrEqual(0);
  let count = tail.readUInt16LE(end + 10);
  let cdAt = tail.readUInt32LE(end + 16);
  const zip64End = count === 0xffff || cdAt === 0xffffffff;
  if (zip64End) {
    expect(tail.readUInt32LE(end - 20)).toBe(0x07064b50);
    const rec = Number(tail.readBigUInt64LE(end - 12)) - tailAt;
    expect(tail.readUInt32LE(rec)).toBe(0x06064b50);
    expect(tail.readUInt16LE(rec + 14)).toBe(45);
    count = Number(tail.readBigUInt64LE(rec + 32));
    cdAt = Number(tail.readBigUInt64LE(rec + 48));
  }
  let at = cdAt - tailAt;
  const entries: CentralEntry[] = [];
  for (let i = 0; i < count; i++) {
    expect(tail.readUInt32LE(at)).toBe(0x02014b50);
    const nameLen = tail.readUInt16LE(at + 28);
    const extraLen = tail.readUInt16LE(at + 30);
    const commentLen = tail.readUInt16LE(at + 32);
    const e: CentralEntry = {
      name: tail.subarray(at + 46, at + 46 + nameLen).toString('utf8'),
      method: tail.readUInt16LE(at + 10),
      crc: tail.readUInt32LE(at + 16),
      csize: tail.readUInt32LE(at + 20),
      usize: tail.readUInt32LE(at + 24),
      offset: tail.readUInt32LE(at + 42),
      needed: tail.readUInt16LE(at + 6),
      zip64: false,
    };
    for (let x = at + 46 + nameLen; x < at + 46 + nameLen + extraLen; ) {
      const id = tail.readUInt16LE(x);
      const len = tail.readUInt16LE(x + 2);
      if (id === 1) {
        e.zip64 = true;
        let f = x + 4;
        for (const k of ['usize', 'csize', 'offset'] as const)
          if (e[k] === 0xffffffff) {
            e[k] = Number(tail.readBigUInt64LE(f));
            f += 8;
          }
        expect(f).toBe(x + 4 + len);
      }
      x += 4 + len;
    }
    expect(e.needed).toBe(e.zip64 ? 45 : 20);
    entries.push(e);
    at += 46 + nameLen + extraLen + commentLen;
  }
  return { entries, zip64End };
}

/** The zip's entries (name -> bytes), read from the central directory, every CRC checked. */
function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const e of centralOf(buf).entries) {
    const dataAt = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
    const raw = buf.subarray(dataAt, dataAt + e.csize);
    const data = e.method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
    expect(data.length, e.name).toBe(e.usize);
    expect(zlib.crc32(data) >>> 0, e.name).toBe(e.crc);
    out.set(e.name, data);
  }
  return out;
}

const collect = async (gen: AsyncIterable<Buffer>) => {
  const parts: Buffer[] = [];
  for await (const b of gen) parts.push(b);
  return Buffer.concat(parts);
};

/** Zips `root` like the route does. */
async function zipOf(root: string, skipIgnored = false) {
  const w = await walkFolder(browser, root, { skipIgnored, collect: true });
  const buf = await collect(zipFolder(w));
  return { w, buf, files: unzip(buf) };
}

const has = (cmd: string, arg: string) => {
  try {
    execFileSync(cmd, [arg], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const HAS_UNZIP = has('unzip', '-v');
const HAS_PYTHON = has('python3', '--version');

/** Info-ZIP's own check of the archive (where unzip is installed). */
function unzipTest(buf: Buffer | string) {
  if (!HAS_UNZIP) return;
  let f = buf as string;
  if (typeof buf !== 'string') {
    f = path.join(dir, `t-${Date.now()}.zip`);
    fs.writeFileSync(f, buf);
  }
  expect(execFileSync('unzip', ['-tq', f], { maxBuffer: 64 * 1024 * 1024 }).toString()).toMatch(/No errors detected/);
}

/** Python's zipfile reads the archive and checks every CRC: [entries, total uncompressed bytes]. */
function pythonTest(file: string): [number, number] {
  if (!HAS_PYTHON) return [-1, -1];
  const script =
    'import sys, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nbad = z.testzip()\nassert bad is None, bad\n' +
    'print(len(z.infolist()), sum(i.file_size for i in z.infolist()))';
  const out = execFileSync('python3', ['-I', '-c', script, file], { timeout: 600_000 }).toString().trim().split(' ');
  return [Number(out[0]), Number(out[1])];
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' }).toString();

describe('walkFolder (the count)', () => {
  it('counts regular files and bytes, hidden ones too; symlinks and special files are skipped, not followed', async () => {
    fs.symlinkSync(path.join(home, 'proj', 'a.txt'), path.join(home, 'proj', 'link.txt'));
    const w = await walkFolder(browser, path.join(home, 'proj'), { skipIgnored: false, collect: false });
    expect(w.count).toBe(5);
    expect(w.bytes).toBe(5 + 1000 + 4 + 3 + 0);
    expect(w.truncated).toBe(false);
    expect(w.inRepo).toBe(false);
    expect(w.skipped).toEqual([{ name: 'link.txt', reason: 'symbolic link (not followed)' }]);
    expect(w.files).toEqual([]);
  });

  it('stops at the entry limit (the count only; the zip walk is unbounded)', async () => {
    const few = await walkFolder(browser, path.join(home, 'proj'), { skipIgnored: false, collect: false, maxEntries: 3 });
    expect(few.truncated).toBe('entries');
    const all = await walkFolder(browser, path.join(home, 'proj'), {
      skipIgnored: false,
      collect: true,
      maxEntries: Number.POSITIVE_INFINITY,
      timeMs: Number.POSITIVE_INFINITY,
    });
    expect(all.truncated).toBe(false);
    expect(all.count).toBe(5);
  });
});

describe('zip contents', () => {
  it('exactly the files with identical bytes under <folder>/, big files streamed, compressed ones stored; unzip -t passes', async () => {
    const big = Buffer.alloc(3 * 1024 * 1024 + 17);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31 + (i >> 9)) & 0xff;
    const rnd = Buffer.from(Array.from({ length: 600 * 1024 }, () => Math.floor(Math.random() * 256)));
    fs.writeFileSync(path.join(home, 'proj', 'big.dat'), big);
    fs.writeFileSync(path.join(home, 'proj', 'photo.jpg'), rnd);
    fs.writeFileSync(path.join(home, 'proj', 'wörld ü.txt'), 'unicode');
    const { files, buf } = await zipOf(path.join(home, 'proj'));
    expect([...files.keys()].sort()).toEqual(
      ['.hidden', 'a.txt', 'big.dat', 'empty.txt', 'photo.jpg', 'src/b.ts', 'src/deep/c.bin', 'wörld ü.txt'].map((n) => `proj/${n}`),
    );
    for (const [name, data] of files) expect(data.equals(fs.readFileSync(path.join(home, name))), name).toBe(true);
    expect(buf.length).toBeLessThan(big.length + rnd.length + 100_000);
    // Small archives stay plain (no Zip64 anywhere), for the oldest unzippers.
    const plain = centralOf(buf);
    expect(plain.zip64End).toBe(false);
    expect(plain.entries.every((e) => !e.zip64 && e.needed === 20)).toBe(true);
    expect(buf.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06]))).toBe(false);
    unzipTest(buf);
  });

  it('skipIgnored: .gitignore, nested .gitignore and info/exclude left out, .git too; tracked files kept', async () => {
    const repo = path.join(home, 'repo');
    fs.mkdirSync(path.join(repo, 'src', 'gen'), { recursive: true });
    git(repo, 'init', '-q');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'build/\n*.log\n');
    fs.writeFileSync(path.join(repo, 'src', '.gitignore'), 'gen/\n');
    fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), 'mine.txt\n');
    fs.mkdirSync(path.join(repo, 'build'));
    fs.writeFileSync(path.join(repo, 'build', 'out.o'), 'obj');
    fs.writeFileSync(path.join(repo, 'debug.log'), 'log');
    fs.writeFileSync(path.join(repo, 'tracked.log'), 'kept');
    fs.writeFileSync(path.join(repo, 'mine.txt'), 'mine');
    fs.writeFileSync(path.join(repo, 'README.md'), '# r');
    fs.writeFileSync(path.join(repo, 'src', 'main.py'), 'print(1)');
    fs.writeFileSync(path.join(repo, 'src', 'gen', 'x.py'), 'x');
    git(repo, 'add', '-f', 'tracked.log', '.gitignore');
    git(repo, 'commit', '-qm', 'init');
    const plan = await walkFolder(browser, repo, { skipIgnored: true, collect: false });
    expect(plan.inRepo).toBe(true);
    const on = await zipOf(repo, true);
    expect([...on.files.keys()].sort()).toEqual(
      ['.gitignore', 'README.md', 'src/.gitignore', 'src/main.py', 'tracked.log'].map((n) => `repo/${n}`),
    );
    expect(on.w.count).toBe(plan.count);
    const off = await zipOf(repo, false);
    const names = [...off.files.keys()];
    expect(names).toContain('repo/build/out.o');
    expect(names).toContain('repo/mine.txt');
    expect(names.some((n) => n.startsWith('repo/.git/'))).toBe(true);
    // A subfolder of the repo: the toggle still applies; an ignored folder itself: nothing to leave out.
    expect((await zipOf(path.join(repo, 'src'), true)).files.has('src/gen/x.py')).toBe(false);
    const ignoredDir = await walkFolder(browser, path.join(repo, 'build'), { skipIgnored: true, collect: true });
    expect(ignoredDir.inRepo).toBe(false);
    expect(ignoredDir.count).toBe(1);
    // Not a repo: the toggle means nothing.
    const plain = await walkFolder(browser, path.join(home, 'proj'), { skipIgnored: true, collect: false });
    expect(plain.skipIgnored).toBe(false);
  });

  it("never the bridge's secrets, even zipping the home folder's parent (also a hard link to the token, and the diag file)", async () => {
    fs.linkSync(path.join(cfg, 'token'), path.join(home, 'proj', 'innocent.txt'));
    fs.symlinkSync(cfg, path.join(home, 'proj', 'cfg-link'));
    const { files, buf } = await zipOf(dir);
    const names = [...files.keys()];
    expect(names.length).toBeGreaterThan(4);
    expect(names.some((n) => n.includes('herdr-mobile'))).toBe(false);
    expect(names.some((n) => n.includes('diag.jsonl'))).toBe(false);
    expect(names.some((n) => n.endsWith('innocent.txt'))).toBe(false);
    for (const data of files.values()) {
      expect(data.toString('latin1')).not.toContain('secret-token');
      expect(data.toString('latin1')).not.toContain('secret-device');
    }
    expect(buf.toString('latin1')).not.toContain('secret-token');
    // The secrets folder itself (and its parent spelled through ..) is refused outright.
    await expect(browser.resolve(path.join(home, '.config', 'x', '..', 'herdr-mobile'))).rejects.toThrow(/secrets/);
  });

  it('symlinks (to files and folders, also outside) are not followed and are listed in _skipped.txt', async () => {
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'far.txt'), 'far away');
    fs.symlinkSync(outside, path.join(home, 'proj', 'out-dir'));
    fs.symlinkSync(path.join(outside, 'far.txt'), path.join(home, 'proj', 'src', 'far-link.txt'));
    fs.symlinkSync('/nonexistent', path.join(home, 'proj', 'broken'));
    const { files } = await zipOf(path.join(home, 'proj'));
    expect([...files.keys()].some((n) => n.includes('far'))).toBe(false);
    const skipped = files.get('proj/_skipped.txt')?.toString() ?? '';
    expect(skipped).toContain('out-dir\tsymbolic link (not followed)');
    expect(skipped).toContain('src/far-link.txt\tsymbolic link (not followed)');
    expect(skipped).toContain('broken\tsymbolic link (not followed)');
  });

  it('sockets and FIFOs are skipped (no hang); an unreadable file goes to _skipped.txt; a name clash picks another name', async () => {
    execFileSync('mkfifo', [path.join(home, 'proj', 'pipe')]);
    const sock = net.createServer();
    await new Promise<void>((r) => sock.listen(path.join(home, 'proj', 'sock'), r));
    fs.writeFileSync(path.join(home, 'proj', 'locked.txt'), 'nope');
    fs.chmodSync(path.join(home, 'proj', 'locked.txt'), 0o000);
    fs.writeFileSync(path.join(home, 'proj', '_skipped.txt'), 'mine');
    try {
      const { files, buf } = await zipOf(path.join(home, 'proj'));
      expect(files.has('proj/pipe')).toBe(false);
      expect(files.has('proj/sock')).toBe(false);
      expect(files.has('proj/locked.txt')).toBe(false);
      expect(files.get('proj/_skipped.txt')?.toString()).toBe('mine');
      const skipped = files.get('proj/_skipped-2.txt')?.toString() ?? '';
      expect(skipped).toContain('locked.txt\tpermission denied');
      expect(skipped).toContain('pipe\tnot a regular file (socket, pipe or device)');
      expect(skipped).toContain('sock\tnot a regular file (socket, pipe or device)');
      unzipTest(buf);
    } finally {
      sock.close();
    }
  });

  it('a file that fails part way is cut there (valid entry) and reported; stopping the stream closes the file', async () => {
    let closed = 0;
    const src = (name: string, fail: boolean): ZipSource => ({
      name,
      mtime: new Date(2020, 0, 2, 3, 4, 6),
      mode: 0o600,
      size: 1024 * 1024,
      open: async () => ({
        stream: async function* () {
          yield Buffer.alloc(300 * 1024, 7);
          if (fail) throw Object.assign(new Error('EIO'), { code: 'EIO' });
          yield Buffer.alloc(300 * 1024, 8);
        },
        readAll: async () => Buffer.alloc(0),
        close: async () => {
          closed++;
        },
      }),
    });
    const problems: { name: string; reason: string }[] = [];
    const buf = await collect(zipStream([src('x/ok.bin', false), src('x/bad.bin', true)], { problems }));
    const files = unzip(buf);
    expect(files.get('x/ok.bin')?.length).toBe(600 * 1024);
    expect(files.get('x/bad.bin')?.length).toBe(300 * 1024);
    expect(problems).toEqual([{ name: 'x/bad.bin', reason: 'read error (EIO) after 307200 bytes (cut short)' }]);
    expect(closed).toBe(2);
    unzipTest(buf);
    // The reader stops after the first chunk: the open file is still closed.
    closed = 0;
    const gen = zipStream([src('y/a.bin', false), src('y/b.bin', false)]);
    await gen.next();
    await gen.next();
    await gen.return(undefined);
    expect(closed).toBe(1);
  });
});

describe('Zip64 (no size or count limit)', () => {
  /** Writes the zip to `file` without storing runs of zeros (a sparse file): a 4.5 GB archive costs a few MB of disk. */
  async function writeSparse(gen: AsyncIterable<Buffer>, file: string): Promise<number> {
    const zero = Buffer.alloc(1024 * 1024);
    const fd = fs.openSync(file, 'w');
    let pos = 0;
    try {
      for await (const b of gen) {
        if (b.length > zero.length || !b.equals(zero.subarray(0, b.length))) fs.writeSync(fd, b, 0, b.length, pos);
        pos += b.length;
      }
      fs.ftruncateSync(fd, pos);
    } finally {
      fs.closeSync(fd);
    }
    return pos;
  }

  it('more than 65 535 entries: Zip64 end record + locator; Node, unzip -t and Python zipfile read every file', async () => {
    const many = path.join(home, 'many');
    const N = 70_000;
    for (let d = 0; d < N / 1000; d++) {
      const sub = path.join(many, `d${String(d).padStart(2, '0')}`);
      fs.mkdirSync(sub, { recursive: true });
      for (let i = 0; i < 1000; i++) fs.writeFileSync(path.join(sub, `f${i}.txt`), `${d}-${i}`);
    }
    const { w, buf, files } = await zipOf(many);
    expect(w.count).toBe(N);
    expect(files.size).toBe(N);
    expect(files.get('many/d69/f999.txt')?.toString()).toBe('69-999');
    const { entries, zip64End } = centralOf(buf);
    expect(zip64End).toBe(true);
    expect(entries.every((e) => !e.zip64)).toBe(true); // offsets and sizes still fit: plain entries
    // The plain end record says "see Zip64" (0xFFFF) instead of a wrong count.
    const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    expect(buf.readUInt16LE(end + 10)).toBe(0xffff);
    unzipTest(buf);
    const f = path.join(dir, 'many.zip');
    fs.writeFileSync(f, buf);
    const [count] = pythonTest(f);
    if (count !== -1) expect(count).toBe(N);
  }, 180_000);

  it('a 4.5 GB stored file and a 4.5 GB deflated file (sparse): Zip64 sizes, offsets past 4 GiB; unzip -t and Python agree', async () => {
    const big = path.join(home, 'big');
    fs.mkdirSync(big);
    const G45 = 4.5 * 1024 ** 3;
    fs.writeFileSync(path.join(big, 'a.txt'), 'first');
    // Sparse: no disk used. .mp4 is stored as is, .bin is deflated.
    for (const n of ['huge.mp4', 'zeros.bin']) {
      fs.writeFileSync(path.join(big, n), '');
      fs.truncateSync(path.join(big, n), G45);
    }
    fs.writeFileSync(path.join(big, 'zz.txt'), 'last one, past 4 GiB');
    const w = await walkFolder(browser, big, { skipIgnored: false, collect: true });
    expect(w.bytes).toBe(2 * G45 + 5 + 20);
    const out = path.join(dir, 'big.zip');
    try {
      const size = await writeSparse(zipFolder(w), out);
      expect(size).toBeGreaterThan(G45);
      expect(fs.statSync(out).blocks * 512).toBeLessThan(64 * 1024 * 1024); // what the test costs on disk

      // Node: the central directory and both ends of the big entries.
      const fd = fs.openSync(out, 'r');
      const read = (at: number, n: number) => {
        const b = Buffer.alloc(n);
        fs.readSync(fd, b, 0, n, at);
        return b;
      };
      const tailAt = size - 64 * 1024;
      const { entries, zip64End } = centralOf(read(tailAt, 64 * 1024), tailAt);
      expect(zip64End).toBe(true);
      const by = new Map(entries.map((e) => [e.name, e]));
      expect([...by.keys()]).toEqual(['big/a.txt', 'big/huge.mp4', 'big/zeros.bin', 'big/zz.txt']);
      expect(by.get('big/a.txt')).toMatchObject({ zip64: false, offset: 0, usize: 5 });
      expect(by.get('big/huge.mp4')).toMatchObject({ zip64: true, method: 0, usize: G45, csize: G45 });
      const zeros = by.get('big/zeros.bin') as CentralEntry;
      expect(zeros).toMatchObject({ zip64: true, method: 8, usize: G45 });
      expect(zeros.offset).toBeGreaterThan(G45);
      expect(zeros.csize).toBeLessThan(10 * 1024 * 1024);
      const last = by.get('big/zz.txt') as CentralEntry;
      expect(last.zip64).toBe(true); // only its offset needs 64 bits
      expect(last.offset).toBeGreaterThan(G45);
      for (const e of [by.get('big/huge.mp4') as CentralEntry, zeros]) {
        const head = read(e.offset, 30 + 64);
        expect(head.readUInt32LE(0)).toBe(0x04034b50);
        expect(head.readUInt16LE(4)).toBe(45);
        expect(head.readUInt32LE(18)).toBe(0xffffffff);
        const nameLen = head.readUInt16LE(26);
        expect(head.readUInt16LE(28)).toBe(20);
        expect(head.readUInt16LE(30 + nameLen)).toBe(1);
        const desc = read(e.offset + 30 + nameLen + 20 + e.csize, 24);
        expect(desc.readUInt32LE(0)).toBe(0x08074b50);
        expect(desc.readUInt32LE(4)).toBe(e.crc);
        expect(Number(desc.readBigUInt64LE(8))).toBe(e.csize);
        expect(Number(desc.readBigUInt64LE(16))).toBe(e.usize);
      }
      const lastHead = read(last.offset, 30);
      const lastData = read(last.offset + 30 + lastHead.readUInt16LE(26) + lastHead.readUInt16LE(28), last.csize);
      expect((last.method === 8 ? zlib.inflateRawSync(lastData) : lastData).toString()).toBe('last one, past 4 GiB');
      fs.closeSync(fd);

      unzipTest(out);
      const [count, total] = pythonTest(out);
      if (count !== -1) expect([count, total]).toEqual([4, 2 * G45 + 25]);
    } finally {
      fs.rmSync(out, { force: true });
    }
  }, 600_000);
});

/** A raw GET (Node's fetch would rewrite Sec-Fetch-* and Host). */
function get(base: string, p: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const [host, port] = base.split(':');
    const r = http.request({ host, port: Number(port), path: p, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.end();
  });
}
const q = (p: string) => encodeURIComponent(p);

describe('routes', () => {
  let app: FastifyInstance | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
  });
  const serve = async (opts: Partial<Parameters<typeof registerFileRoutes>[1]> = {}) => {
    app = Fastify();
    registerFileRoutes(app, { browser, ...opts });
    await app.listen({ host: '127.0.0.1', port: 0 });
    return `127.0.0.1:${(app.server.address() as net.AddressInfo).port}`;
  };

  it('plan: counts, toggle, no limits; zip: attachment <folder>.zip (RFC 5987), application/zip, no-store', async () => {
    const base = await serve();
    const p = await get(base, `/api/fs/zip/plan?path=${q('~/proj')}&skipIgnored=1`);
    expect(p.status).toBe(200);
    const plan = JSON.parse(p.body.toString()) as FsZipPlan;
    expect(plan).toMatchObject({
      kind: 'zip-plan',
      name: 'proj',
      files: 5,
      bytes: 1012,
      truncated: false,
      inRepo: false,
      skipIgnored: false,
    });
    expect(Object.keys(plan).sort()).toEqual(['bytes', 'files', 'inRepo', 'kind', 'name', 'path', 'skipIgnored', 'skipped', 'truncated']);
    fs.renameSync(path.join(home, 'proj'), path.join(home, 'résumé dir'));
    const z = await get(base, `/api/fs/zip?path=${q('~/résumé dir')}`);
    expect(z.status).toBe(200);
    expect(z.headers['content-type']).toBe('application/zip');
    expect(z.headers['content-disposition']).toBe(`attachment; filename="r_sum_ dir.zip"; filename*=UTF-8''r%C3%A9sum%C3%A9%20dir.zip`);
    expect(z.headers['cache-control']).toBe('no-store');
    expect(z.headers['x-content-type-options']).toBe('nosniff');
    expect(unzip(z.body).size).toBe(5);
  });

  it('refusals: a file 400, missing 404, private 403, /proc 400 (never 413: no size limit)', async () => {
    const base2 = await serve();
    expect((await get(base2, `/api/fs/zip?path=${q('~/proj/a.txt')}`)).status).toBe(400);
    expect((await get(base2, `/api/fs/zip/plan?path=${q('~/nope')}`)).status).toBe(404);
    for (const x of [cfg, '~/.config/herdr-mobile', '~/.config/herdr-mobile/../herdr-mobile']) {
      expect((await get(base2, `/api/fs/zip?path=${q(x)}`)).status, x).toBe(403);
      expect((await get(base2, `/api/fs/zip/plan?path=${q(x)}`)).status, x).toBe(403);
    }
    expect((await get(base2, `/api/fs/zip/plan?path=${q('/proc')}`)).status).toBe(400);
    expect((await get(base2, '/api/fs/zip')).status).toBe(400);
  });

  it('one zip at a time per device; the slot frees when the client goes away', async () => {
    const big = Buffer.alloc(8 * 1024 * 1024);
    for (let i = 0; i < big.length; i += 4) big.writeUInt32LE((i * 2654435761) >>> 0, i);
    fs.writeFileSync(path.join(home, 'proj', 'big.dat'), big);
    const base = await serve();
    const [host, port] = base.split(':');
    const slow = http.get({ host, port: Number(port), path: `/api/fs/zip?path=${q('~/proj')}` });
    const res = await new Promise<http.IncomingMessage>((r) => slow.once('response', r));
    expect(res.statusCode).toBe(200);
    res.pause();
    const second = await get(base, `/api/fs/zip?path=${q('~/proj/src')}`);
    expect(second.status).toBe(429);
    expect(JSON.parse(second.body.toString()).error).toMatch(/already being made/);
    slow.destroy();
    let after = 0;
    for (let i = 0; i < 100 && after !== 200; i++) {
      await new Promise((r) => setTimeout(r, 20));
      after = (await get(base, `/api/fs/zip?path=${q('~/proj/src')}`)).status;
    }
    expect(after).toBe(200);
  });

  it('behind the session: 401 without, 403 cross-site; the zip is logged by path (never content)', async () => {
    const stream = new PassThrough();
    let log = '';
    stream.on('data', (c: Buffer) => {
      log += c.toString();
    });
    const tb = await startBridge({ home, configDir: cfg, logLevel: 'info', logStream: stream, diagFile: diag });
    try {
      for (const p of [`/api/fs/zip/plan?path=${q('~/proj')}`, `/api/fs/zip?path=${q('~/proj')}`]) {
        expect((await get(tb.base, p)).status, p).toBe(401);
        expect((await get(tb.base, p, { cookie: 'hm_session=nope' })).status, p).toBe(401);
        expect((await get(tb.base, p, { cookie: tb.cookie, 'sec-fetch-site': 'cross-site' })).status, p).toBe(403);
        expect((await get(tb.base, p, { cookie: tb.cookie, 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate' })).status, p).toBe(
          403,
        );
        expect((await get(tb.base, p, { cookie: tb.cookie, origin: 'http://evil.example' })).status, p).toBe(403);
        expect(
          (await get(tb.base, p, { cookie: tb.cookie, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate' })).status,
          p,
        ).toBe(200);
      }
      await new Promise((r) => setTimeout(r, 50));
      expect(log).toContain('"msg":"folder zip"');
      expect(log).toContain(`"path":"${path.join(home, 'proj')}"`);
      expect(log).toContain('"files":5');
      expect(log).toContain('"msg":"folder zip sent"');
      expect(log).not.toContain('hello');
    } finally {
      await tb.stop();
    }
  });
});
