import fs from 'node:fs/promises';
import type { LimitKind } from '@herdr-mobile/protocol';
import { type Logger, silentLogger } from '../log.js';
import { parseLine, readForward } from '../transcripts/jsonl.js';
import { isWorkingEntry, type LimitHit, limitFromEntry, limitFromScreen, resetAt } from './detect.js';

/** A local Claude agent as the watcher needs it. */
export interface LimitAgent {
  id: string;
  /** Its transcript (world `transcript`), null when unknown: then only the screen fallback applies. */
  transcript: string | null;
  /** Which login it runs under: agents with the same key share one limit (account, else config dir). */
  key: string;
}

export interface LimitEvent {
  key: string;
  /** The agent that showed it first. */
  terminalId: string;
  hit: LimitHit;
}

export interface LimitWatcherOptions {
  agents: () => LimitAgent[];
  onLimit: (e: LimitEvent) => void;
  /** The screen rows of an agent, only when the bridge already mirrors it (never scrolls or attaches); null otherwise. */
  screen?: (terminalId: string) => Promise<string[] | null>;
  pollMs?: number;
  /** A limit with no reset time Claude gave clears after this long anyway (default 5 h). */
  fallbackClearMs?: number;
  logger?: Logger;
  now?: () => number;
}

interface FileState {
  offset: number;
  agent: string;
}

/**
 * Watches every local Claude agent's transcript for Claude's limit / logout
 * messages and raises ONE event per login (key) and kind until it clears: an agent
 * on that login gets a real reply again, or the reset time Claude gave passes.
 * Only what is written after the bridge starts counts (files known at start are
 * read from their end; files created later from their start).
 */
export class LimitWatcher {
  private readonly files = new Map<string, FileState>();
  /** `${key}|${kind}` -> when it clears on its own. */
  private readonly active = new Map<string, number>();
  /** The limit line last seen on each agent's screen (the same old line isn't news twice). */
  private readonly screenSeen = new Map<string, string>();
  private readonly log: Logger;
  private readonly now: () => number;
  private startedAt = 0;
  private primed = false;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly opts: LimitWatcherOptions) {
    this.log = opts.logger ?? silentLogger;
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.startedAt = this.now();
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.opts.pollMs ?? 3000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass over the transcripts (one at a time). The first pass only notes where each file ends. */
  poll(): Promise<void> {
    if (!this.running) {
      this.running = this.pass().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  /** These agents just stopped working: agents without a transcript get their (already mirrored) screen checked. */
  async turnEnded(agents: readonly LimitAgent[]): Promise<void> {
    const read = this.opts.screen;
    if (!read) return;
    for (const a of agents) {
      if (a.transcript) continue;
      const rows = await read(a.id).catch(() => null);
      if (!rows) continue;
      const found = limitFromScreen(rows);
      if (!found || this.screenSeen.get(a.id) === found.line) continue;
      this.screenSeen.set(a.id, found.line);
      this.raise(a, found.hit);
    }
  }

  private async pass(): Promise<void> {
    const agents = this.opts.agents();
    const live = new Set<string>();
    for (const a of agents) {
      if (!a.transcript) continue;
      live.add(a.transcript);
      try {
        await this.read(a, a.transcript);
      } catch (err) {
        this.log.debug({ terminal: a.id, code: (err as NodeJS.ErrnoException).code ?? 'error' }, 'limit watch: read failed');
      }
    }
    for (const p of this.files.keys()) if (!live.has(p)) this.files.delete(p);
    const ids = new Set(agents.map((a) => a.id));
    for (const id of this.screenSeen.keys()) if (!ids.has(id)) this.screenSeen.delete(id);
    this.primed = true;
  }

  private async read(agent: LimitAgent, file: string): Promise<void> {
    const st = await fs.stat(file).catch(() => null);
    let state = this.files.get(file);
    if (!state) {
      // Never old history: a file known at start is read from its end; one made since, from its start.
      const fresh = this.primed && st !== null && st.birthtimeMs > 0 && st.birthtimeMs >= this.startedAt - BIRTH_SLACK_MS;
      state = { offset: st && !fresh ? st.size : 0, agent: agent.id };
      this.files.set(file, state);
    }
    state.agent = agent.id;
    if (!st) return;
    if (st.size < state.offset) state.offset = st.size; // replaced or truncated: carry on from here
    if (st.size === state.offset) return;
    const fh = await fs.open(file, 'r');
    try {
      const { lines, next } = await readForward(fh, state.offset, st.size);
      state.offset = next;
      for (const line of lines) {
        const entry = parseLine(line.text);
        const hit = limitFromEntry(entry);
        if (hit) this.raise(agent, hit);
        else if (isWorkingEntry(entry)) this.clear(agent.key);
      }
    } finally {
      await fh.close();
    }
  }

  private raise(agent: LimitAgent, hit: LimitHit): void {
    const now = this.now();
    const k = `${agent.key}|${hit.kind}`;
    const until = this.active.get(k);
    if (until !== undefined && until > now) return;
    // A reset time that has already passed (a zone or year read wrong) must not make every later message news.
    const reset = resetAt(hit.resets, now);
    this.active.set(k, reset !== null && reset > now ? reset : now + (this.opts.fallbackClearMs ?? 5 * 3_600_000));
    this.opts.onLimit({ key: agent.key, terminalId: agent.id, hit });
  }

  /** An agent on this login got a real reply: its limits (and logout) are over. */
  private clear(key: string): void {
    for (const kind of KINDS) this.active.delete(`${key}|${kind}`);
  }
}

/** File times are coarser than Date.now(): a file born this close before the start counts as new. */
const BIRTH_SLACK_MS = 1000;

const KINDS: readonly LimitKind[] = ['session', 'weekly', 'logout'];
