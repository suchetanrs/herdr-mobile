/*
 * `GET /api/clipboard`: the laptop's clipboard text, read on demand (laptop -> phone only).
 * 200 with text, `empty` (nothing on the clipboard) or `error` "clipboard holds no text" (an image, files...);
 * 503 with `error` when the bridge couldn't read it; 429 when asked too often.
 */
export type ClipboardResult =
  | {
      text: string;
      /** UTF-8 bytes of `text` (after any cut). */
      bytes: number;
      /** The clipboard held more than CLIPBOARD_MAX_BYTES: `text` is its start. */
      truncated?: true;
    }
  | { empty: true }
  | { error: string };

/** The most clipboard text the bridge returns (1 MB). */
export const CLIPBOARD_MAX_BYTES = 1024 * 1024;
