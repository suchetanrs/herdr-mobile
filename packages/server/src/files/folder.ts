import fs from 'node:fs';
import path from 'node:path';
import type { FileBrowser } from './browse.js';
import { gitIgnored, IGNORE_MAX, type IgnoreOptions, inWorkTree } from './ignored.js';
import { handleReader, type ZipProblem, ZipSkip, type ZipSource, zipStream } from './zipfile.js';

/** A regular file found in the folder. */
export interface FolderFile {
  abs: string;
  /** Path from the folder ('/'-separated). */
  rel: string;
  size: number;
  mtime: Date;
  mode: number;
  dev: number;
  ino: number;
}

export interface FolderWalk {
  /** The folder's real path and name. */
  root: string;
  name: string;
  /** The files (only when asked to collect them), sorted by path. */
  files: FolderFile[];
  count: number;
  bytes: number;
  /** Why the walk stopped early, if it did: too many entries looked at, or too slow. */
  truncated: false | 'entries' | 'time';
  /** Left out, with why (for `_skipped.txt`): symbolic links, sockets/pipes/devices, unreadable folders. */
  skipped: ZipProblem[];
  inRepo: boolean;
  skipIgnored: boolean;
}

export interface WalkOptions {
  /** Leave out what git ignores, and `.git` (only inside a git work tree). */
  skipIgnored: boolean;
  /** Keep the file list (to zip it), not only the counts. */
  collect: boolean;
  /** Entries looked at, at most. */
  maxEntries?: number;
  /** Give up after this long. */
  timeMs?: number;
  signal?: AbortSignal;
  ignore?: IgnoreOptions;
}

export const WALK_MAX_ENTRIES = 300_000;
export const WALK_TIME_MS = 10_000;
/** Folders read at once. */
const PARALLEL = 6;

/**
 * Everything under a folder that a zip of it would hold: regular files only, never following a symbolic link
 * (links are reported, not stored), never into /proc, /sys or /dev, never the bridge's own secrets (left out
 * silently, wherever they are in the tree, hard links too). With `skipIgnored` in a git work tree, what git
 * ignores is left out (one `git check-ignore` per folder). Bounded by entries and time.
 */
export async function walkFolder(browser: FileBrowser, root: string, opts: WalkOptions): Promise<FolderWalk> {
  const name = root === '/' ? 'root' : path.basename(root);
  const isPrivate = browser.privateCheck();
  let privateInodes: Set<string> | null = null;
  const inRepo = await inWorkTree(root, opts.ignore);
  const skipIgnored = opts.skipIgnored && inRepo;
  const maxEntries = opts.maxEntries ?? WALK_MAX_ENTRIES;
  const deadline = Date.now() + (opts.timeMs ?? WALK_TIME_MS);
  const out: FolderWalk = { root, name, files: [], count: 0, bytes: 0, truncated: false, skipped: [], inRepo, skipIgnored };
  let entries = 0;
  const join = (rel: string, n: string) => (rel ? `${rel}/${n}` : n);

  const readDir = async (abs: string, rel: string): Promise<Array<{ abs: string; rel: string }>> => {
    const found: fs.Dirent[] = [];
    let handle: fs.Dir;
    try {
      handle = await fs.promises.opendir(abs, { bufferSize: 128 });
    } catch (e) {
      out.skipped.push({ name: rel || '.', reason: `folder not readable (${errText(e)})` });
      return [];
    }
    try {
      for await (const d of handle) {
        if (++entries > maxEntries) {
          out.truncated ||= 'entries';
          break;
        }
        found.push(d);
      }
    } catch (e) {
      out.skipped.push({ name: rel || '.', reason: `folder not fully readable (${errText(e)})` });
    } finally {
      await handle.close().catch(() => {});
    }
    const ignored = new Set<string>();
    if (skipIgnored) {
      for (let i = 0; i < found.length; i += IGNORE_MAX) {
        const part = found.slice(i, i + IGNORE_MAX).map((d) => ({ name: d.name, dir: d.isDirectory() }));
        for (const n of await gitIgnored(abs, part, opts.ignore)) ignored.add(n);
      }
    }
    const subdirs: Array<{ abs: string; rel: string }> = [];
    const files: Array<{ abs: string; rel: string }> = [];
    for (const d of found) {
      if (ignored.has(d.name)) continue;
      const full = path.join(abs, d.name);
      const r = join(rel, d.name);
      if (isPrivate(full)) continue;
      if (d.isSymbolicLink()) out.skipped.push({ name: r, reason: 'symbolic link (not followed)' });
      else if (d.isDirectory()) {
        if (browser.isPseudo(full)) out.skipped.push({ name: r, reason: 'system folder (never zipped)' });
        else subdirs.push({ abs: full, rel: r });
      } else if (d.isFile()) files.push({ abs: full, rel: r });
      else if (d.isFIFO() || d.isSocket() || d.isBlockDevice() || d.isCharacterDevice())
        out.skipped.push({ name: r, reason: 'not a regular file (socket, pipe or device)' });
      else files.push({ abs: full, rel: r }); // type unknown to readdir: lstat decides below
    }
    const stats = await Promise.all(files.map((f) => fs.promises.lstat(f.abs).catch((e: unknown) => e as Error)));
    files.forEach((f, i) => {
      const st = stats[i];
      if (!(st instanceof fs.Stats)) {
        out.skipped.push({ name: f.rel, reason: errText(st) });
        return;
      }
      if (st.isDirectory()) {
        subdirs.push(f);
        return;
      }
      if (!st.isFile()) {
        out.skipped.push({ name: f.rel, reason: st.isSymbolicLink() ? 'symbolic link (not followed)' : 'not a regular file' });
        return;
      }
      // Another name (hard link) for one of the bridge's secret files.
      if (st.nlink > 1) {
        privateInodes ??= browser.privateInodes();
        if (privateInodes.has(`${st.dev}:${st.ino}`)) return;
      }
      out.count++;
      out.bytes += st.size;
      if (opts.collect) out.files.push({ abs: f.abs, rel: f.rel, size: st.size, mtime: st.mtime, mode: st.mode, dev: st.dev, ino: st.ino });
    });
    return subdirs;
  };

  let level = [{ abs: root, rel: '' }];
  while (level.length > 0) {
    const next: Array<{ abs: string; rel: string }> = [];
    for (let i = 0; i < level.length; i += PARALLEL) {
      if (opts.signal?.aborted) throw new Error('aborted');
      if (out.truncated) break;
      if (Date.now() > deadline) {
        out.truncated = 'time';
        break;
      }
      const subs = await Promise.all(level.slice(i, i + PARALLEL).map((d) => readDir(d.abs, d.rel)));
      for (const s of subs) next.push(...s);
    }
    if (out.truncated) break;
    level = next;
  }
  if (opts.collect) out.files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  out.skipped.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

const errText = (e: unknown) => {
  const code = (e as NodeJS.ErrnoException)?.code;
  return code === 'EACCES' || code === 'EPERM' ? 'permission denied' : code === 'ENOENT' ? 'gone' : (code ?? 'error');
};

/**
 * The walk's files as zip sources under `<name>/`: each opened only when its turn comes, without following a
 * link and without blocking on a pipe, and refused if it is no longer the regular file the walk saw.
 */
export function zipSources(walk: FolderWalk): ZipSource[] {
  return walk.files.map((f) => ({
    name: `${walk.name}/${f.rel}`,
    mtime: f.mtime,
    mode: f.mode,
    size: f.size,
    open: async () => {
      const handle = await fs.promises.open(f.abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const st = await handle.stat();
        if (!st.isFile() || st.ino !== f.ino || st.dev !== f.dev) throw new ZipSkip('changed while zipping');
        return handleReader(handle, st.size);
      } catch (e) {
        await handle.close().catch(() => {});
        throw e;
      }
    },
  }));
}

/**
 * The zip of a walk (collected): the files under `<name>/`, then `<name>/_skipped.txt` when anything was left out
 * (by the walk, or unreadable now). `problems` ends up holding everything left out.
 */
export function zipFolder(walk: FolderWalk, problems: ZipProblem[] = []): AsyncGenerator<Buffer> {
  problems.push(...walk.skipped.map((p) => ({ name: `${walk.name}/${p.name}`, reason: p.reason })));
  return zipStream(zipSources(walk), { problems, trailer: (all) => skippedFile(walk, all) });
}

/** `_skipped.txt` (another name if the folder has one): what was left out and why, capped at 512 KB. */
function skippedFile(walk: FolderWalk, problems: ZipProblem[]): { name: string; data: Buffer } | null {
  if (problems.length === 0) return null;
  const taken = new Set(walk.files.map((f) => f.rel));
  let file = '_skipped.txt';
  for (let i = 2; taken.has(file); i++) file = `_skipped-${i}.txt`;
  const lines = [`Left out of ${walk.name}.zip (${problems.length}):`, ''];
  let size = 0;
  const prefix = `${walk.name}/`;
  for (const p of problems) {
    const line = `${p.name.startsWith(prefix) ? p.name.slice(prefix.length) : p.name}\t${p.reason}`;
    size += Buffer.byteLength(line) + 1;
    if (size > 512 * 1024) {
      lines.push(`... and ${problems.length - (lines.length - 2)} more`);
      break;
    }
    lines.push(line);
  }
  return { name: `${walk.name}/${file}`, data: Buffer.from(`${lines.join('\n')}\n`, 'utf8') };
}
