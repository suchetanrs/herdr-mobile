import { randomBytes } from 'node:crypto';
import { type FSWatcher, watch } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ARCHIVE_FILE_VERSION } from '@herdr-mobile/protocol';
import { type Logger, silentLogger } from '../log.js';

export type ArchiveKind = 'space' | 'agent';

export interface ArchiveState {
  spaces: ReadonlySet<string>;
  agents: ReadonlySet<string>;
}

/** Ids kept at most per kind, and the longest id: the file is ours, but a bad write must not grow without end. */
const MAX_IDS = 5000;
const MAX_ID_LENGTH = 200;

const empty = (): ArchiveState => ({ spaces: new Set(), agents: new Set() });

const ids = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= MAX_ID_LENGTH).slice(0, MAX_IDS)
    : [];

/** The file's text -> state. Anything unreadable is an empty archive (the next write replaces it). */
export function parseArchive(text: string | null): ArchiveState {
  if (!text) return empty();
  try {
    const d = JSON.parse(text) as { version?: unknown; spaces?: unknown; agents?: unknown };
    if (!d || typeof d !== 'object' || d.version !== ARCHIVE_FILE_VERSION) return empty();
    return { spaces: new Set(ids(d.spaces)), agents: new Set(ids(d.agents)) };
  } catch {
    return empty();
  }
}

function wellFormed(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export function formatArchive(s: ArchiveState): string {
  return `${JSON.stringify({ version: ARCHIVE_FILE_VERSION, spaces: [...s.spaces].sort(), agents: [...s.agents].sort() })}\n`;
}

/**
 * Whether an id still exists, for pruning: false = gone, null = can't tell now (core away, not listed yet).
 * Ids from another machine (`vps/t7`) are never asked about: that machine may only be away.
 */
export type Knows = (kind: ArchiveKind, id: string) => boolean | null;

/**
 * The archive file shared with the desktop mods (my-spaces, my-agents: their archive.py writes the same file).
 * Read on start, then on fs.watch of its folder plus a poll (watches miss renames on some filesystems).
 * Writes are read-modify-write: the file is re-read just before writing, so a mod's change made meanwhile
 * is kept; written to a temp file in the same folder, then renamed over it (atomic). Last writer wins.
 */
export class ArchiveStore {
  private current: ArchiveState = empty();
  private text: string | null = null;
  private watcher: FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly log: Logger;

  constructor(private readonly opts: { file: string; onChange: () => void; pollMs?: number; logger?: Logger }) {
    this.log = opts.logger ?? silentLogger;
  }

  get state(): ArchiveState {
    return this.current;
  }

  get file(): string {
    return this.opts.file;
  }

  async start(): Promise<void> {
    await this.reload();
    const dir = path.dirname(this.opts.file);
    try {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      this.watcher = watch(dir, (_ev, name) => {
        if (!name || name === path.basename(this.opts.file)) void this.reload();
      });
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = null;
      });
    } catch (e) {
      this.log.warn({ err: (e as Error).message }, 'archive: no watch (polling only)');
    }
    this.timer = setInterval(() => void this.reload(), this.opts.pollMs ?? 2500);
    this.timer.unref?.();
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async read(): Promise<string | null> {
    try {
      return await fs.readFile(this.opts.file, 'utf8');
    } catch {
      return null;
    }
  }

  /** Re-reads the file; `onChange` when what it says changed. */
  async reload(): Promise<void> {
    const text = await this.read();
    if (text === this.text) return;
    // Half-written by something that doesn't rename (an editor): keep what we have and look again on the next poll.
    if (text !== null && !wellFormed(text)) return;
    this.adopt(text);
  }

  private adopt(text: string | null): void {
    this.text = text;
    const next = parseArchive(text);
    const same = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((x) => b.has(x));
    if (same(next.spaces, this.current.spaces) && same(next.agents, this.current.agents)) return;
    this.current = next;
    this.opts.onChange();
  }

  /** Archives or restores one id; also drops this machine's ids that `knows` says are gone. */
  set(kind: ArchiveKind, id: string, archived: boolean, knows?: Knows): Promise<void> {
    const run = this.queue.then(() => this.write(kind, id, archived, knows));
    this.queue = run.catch(() => {});
    return run;
  }

  private async write(kind: ArchiveKind, id: string, archived: boolean, knows?: Knows): Promise<void> {
    const fresh = parseArchive(await this.read());
    const next = { spaces: new Set(fresh.spaces), agents: new Set(fresh.agents) };
    const mine = kind === 'space' ? next.spaces : next.agents;
    if (archived) mine.add(id);
    else mine.delete(id);
    if (knows) {
      for (const [k, set] of [
        ['space', next.spaces],
        ['agent', next.agents],
      ] as const) {
        for (const x of [...set]) if (x !== id && !x.includes('/') && knows(k, x) === false) set.delete(x);
      }
    }
    const text = formatArchive(next);
    const dir = path.dirname(this.opts.file);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `.${path.basename(this.opts.file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    try {
      await fs.writeFile(tmp, text, { mode: 0o600 });
      await fs.rename(tmp, this.opts.file);
    } catch (e) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
    this.adopt(text);
  }
}
