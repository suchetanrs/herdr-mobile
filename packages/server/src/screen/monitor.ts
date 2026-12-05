import type { ScreenAction, ScreenLock } from '@herdr-mobile/protocol';
import { type Logger, silentLogger } from '../log.js';
import { type ScreenAdapter, ScreenRefused } from './adapter.js';

export class ScreenError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ScreenMonitorOptions {
  adapter: ScreenAdapter;
  /** The lock state changed (or appeared/disappeared). */
  onChange: () => void;
  logger?: Logger;
  /** Poll interval without a working watch (2 s), and as a backstop with one (15 s). */
  pollMs?: number;
  watchedPollMs?: number;
}

/**
 * The laptop's screen lock, kept current: re-read on every watch poke (debounced) and on a poll. `state` is
 * null when there is no graphical session to show. Lock/unlock go to the session read just before.
 */
export class ScreenMonitor {
  private current: ScreenLock | null = null;
  private timer: NodeJS.Timeout | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private stopWatch: (() => void) | null = null;
  private watching = false;
  private reading: Promise<void> | null = null;
  private again = false;
  private failing = false;
  private stopped = false;
  private readonly log: Logger;
  private readonly pollMs: number;
  private readonly watchedPollMs: number;

  constructor(private readonly opts: ScreenMonitorOptions) {
    this.log = opts.logger ?? silentLogger;
    this.pollMs = opts.pollMs ?? 2000;
    this.watchedPollMs = opts.watchedPollMs ?? 15_000;
  }

  get state(): ScreenLock | null {
    return this.current;
  }

  start(): void {
    if (this.opts.adapter.watch) {
      this.watching = true;
      this.stopWatch = this.opts.adapter.watch(
        () => this.poke(),
        () => {
          this.watching = false;
          this.log.warn({}, 'screen lock: watch ended; polling');
        },
      );
    }
    void this.refresh();
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    this.stopWatch?.();
    this.stopWatch = null;
    if (this.timer) clearTimeout(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    this.timer = this.debounce = null;
  }

  /** Re-read soon (several pokes in a row make one read). */
  poke(): void {
    if (this.debounce || this.stopped) return;
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.refresh();
    }, 150);
    this.debounce.unref?.();
  }

  /** Reads the state now; one read at a time (a call during a read makes one more after it). */
  refresh(): Promise<void> {
    if (this.reading) {
      this.again = true;
      return this.reading;
    }
    const run = async () => {
      try {
        do {
          this.again = false;
          await this.readOnce();
        } while (this.again);
      } finally {
        this.reading = null;
      }
    };
    this.reading = run();
    return this.reading;
  }

  /** Locks or unlocks the user's graphical session; `device` names who asked, for the journal. */
  async act(action: ScreenAction, device: string): Promise<ScreenLock> {
    let session: Awaited<ReturnType<ScreenAdapter['read']>>;
    try {
      session = await this.opts.adapter.read();
    } catch {
      session = null;
    }
    if (!session) throw new ScreenError(404, 'No screen session to lock');
    try {
      await this.opts.adapter.act(action, session.id);
    } catch (e) {
      if (e instanceof ScreenRefused) {
        this.log.warn({ session: session.id, err: e.message }, `screen ${action} refused`);
        throw new ScreenError(403, 'Not your screen session');
      }
      this.log.warn({ session: session.id, err: (e as Error).message }, `screen ${action} failed`);
      throw new ScreenError(502, action === 'lock' ? "Couldn't lock the screen" : "Couldn't unlock the screen");
    }
    this.log.info({ session: session.id, device }, `screen ${action}ed from ${device}`);
    // The desktop sets LockedHint once its lock screen is up (or down): look again shortly after, too.
    await this.refresh();
    for (const ms of [1000, 3000]) setTimeout(() => this.poke(), ms).unref?.();
    return { locked: this.current?.locked ?? action === 'lock' };
  }

  private async readOnce(): Promise<void> {
    let next: ScreenLock | null = null;
    try {
      const s = await this.opts.adapter.read();
      next = s ? { locked: s.locked, remote: s.remote } : null;
      this.failing = false;
    } catch (e) {
      if (!this.failing) this.log.warn({ err: (e as Error).message }, 'screen lock: logind unavailable; indicator hidden');
      this.failing = true;
    }
    if (next?.locked === this.current?.locked && next?.remote === this.current?.remote && (next === null) === (this.current === null))
      return;
    this.current = next;
    this.opts.onChange();
  }

  private schedule(): void {
    this.timer = setTimeout(
      () => {
        if (this.stopped) return;
        void this.refresh();
        this.schedule();
      },
      this.watching ? this.watchedPollMs : this.pollMs,
    );
    this.timer.unref?.();
  }
}
