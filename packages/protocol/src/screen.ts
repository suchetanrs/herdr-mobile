/*
 * The laptop's screen lock (logind's LockedHint of the user's graphical session), in the world as `screen`,
 * plus `POST /api/screen/lock` and `POST /api/screen/unlock` (no body needed; JSON content type required).
 * Added with SCREEN_PROTOCOL_VERSION 1; older bridges send no `screen`, and a client then shows nothing.
 */

/** Bumped when `ScreenLock` or the screen routes change in a way older clients can't read. */
export const SCREEN_PROTOCOL_VERSION = 1;

export interface ScreenLock {
  /** The session's screen is locked now. */
  locked: boolean;
  /**
   * The session is a remote login (GNOME Remote Login / RDP, no seat): the laptop's own screen is separate (it shows
   * the login screen). Sent by bridges since task 51; absent from older ones means local.
   */
  remote?: boolean;
}

export type ScreenAction = 'lock' | 'unlock';

/** `POST /api/screen/:action` answers. */
export type ScreenActionResult = { ok: true; locked: boolean } | { error: string };
