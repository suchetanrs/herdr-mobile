import type { ScreenAction } from '@herdr-mobile/protocol';

/** The user's graphical session as the bridge sees it. */
export interface ScreenSession {
  /** logind's session id ("3"). */
  id: string;
  locked: boolean;
  /** A remote login (GNOME Remote Login / RDP) with no seat: the laptop's own screen shows something else. */
  remote: boolean;
}

/**
 * Where the screen lock lives: logind for real (logind.ts), in memory for tests (fake.ts). The bridge only ever
 * acts on the session `read` found, and an adapter refuses any session that isn't the user's own graphical one.
 */
export interface ScreenAdapter {
  /** The user's graphical session and whether it is locked; null when there is none or it can't be told. */
  read(): Promise<ScreenSession | null>;
  /** Locks or unlocks exactly that session. Throws ScreenRefused for a session that isn't the user's graphical one. */
  act(action: ScreenAction, sessionId: string): Promise<void>;
  /**
   * Optional: calls `poke` whenever the lock may have changed, and `ended` if it stops watching on its own;
   * returns the stop function. Without a watch the monitor polls faster.
   */
  watch?(poke: () => void, ended: () => void): () => void;
}

export class ScreenRefused extends Error {}
