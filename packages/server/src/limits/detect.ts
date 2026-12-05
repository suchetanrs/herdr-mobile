import type { LimitKind } from '@herdr-mobile/protocol';

/**
 * How Claude Code (2.1.33x) says a login ran out or was logged out. In the
 * transcript it writes a synthetic assistant entry (`model: "<synthetic>"`,
 * `isApiErrorMessage: true`) with `error: "rate_limit"` ("You've hit your weekly
 * limit · resets Nov 28, 8:30pm (Asia/Kolkata)") or `error:
 * "authentication_failed"` ("Login expired · Please run /login"). The screen
 * shows the same text under the prompt (`⎿  You've hit your ...`).
 */
export interface LimitHit {
  kind: LimitKind;
  /** What Claude said about the reset ("8:30pm (Asia/Kolkata)"), if anything. */
  resets: string | null;
}

/** Subscription limits only: monthly spend / usage credits / fast mode are not this. */
const SESSION = /You[’']ve (?:hit|reached) your (?:session |5-hour |usage )?limit\b|usage limit reached/i;
const WEEKLY = /You[’']ve (?:hit|reached) your (?:weekly|opus|sonnet|fable|model) limit\b/i;
const LOGOUT =
  /Please run \/login|Run \/login|Login expired|Login reached its time limit|Not logged in|OAuth token (?:revoked|has expired)|Invalid API key|Authentication required|Sign in again/i;
/** A Cloudflare block also says "Please run /login", but logging in again doesn't help: not a logout. */
const NOT_LOGOUT = /Cloudflare/i;
const RESETS = /\bresets?(?: at)? ([^·\n]{1,60})/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal control characters from what Claude printed
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/** Classifies one message Claude printed; null when it isn't a limit or logout. */
export function limitFromText(text: string, hint?: 'rate_limit' | 'authentication_failed'): LimitHit | null {
  let kind: LimitKind | null = null;
  if (WEEKLY.test(text)) kind = 'weekly';
  else if (SESSION.test(text)) kind = 'session';
  else if (hint === 'authentication_failed' || LOGOUT.test(text)) kind = NOT_LOGOUT.test(text) ? null : 'logout';
  if (!kind) return null;
  const m = kind === 'logout' ? null : RESETS.exec(text);
  const resets = m?.[1]
    ? m[1]
        .replace(CONTROL, '')
        .trim()
        .replace(/[.\s]+$/, '')
    : '';
  return { kind, resets: resets || null };
}

interface Entry {
  type?: unknown;
  isApiErrorMessage?: unknown;
  error?: unknown;
  message?: { model?: unknown; content?: unknown };
}

function textOf(e: Entry): string {
  const c = e.message?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c
    .map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
    .join(' ');
}

/** A transcript entry Claude wrote for a limit or a logout (structured fields first, then its text). */
export function limitFromEntry(entry: unknown): LimitHit | null {
  if (!entry || typeof entry !== 'object') return null;
  const e = entry as Entry;
  if (e.type !== 'assistant' || e.isApiErrorMessage !== true) return null;
  if (e.error === 'rate_limit') return limitFromText(textOf(e), 'rate_limit');
  if (e.error === 'authentication_failed') return limitFromText(textOf(e), 'authentication_failed');
  // Other API errors (server_error, network) are not limits, unless the text says so.
  return e.error === undefined ? limitFromText(textOf(e)) : null;
}

/** A real reply from the model: the agent works again, so its login is fine. */
export function isWorkingEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const e = entry as Entry;
  return (
    e.type === 'assistant' && e.isApiErrorMessage !== true && typeof e.message?.model === 'string' && e.message.model !== '<synthetic>'
  );
}

/**
 * The screen fallback (agents without a transcript): the bottom-most line that is
 * one of Claude's limit/logout messages. Anchored to the line start (after Claude's
 * `⎿` / `●` gutter) so prose that merely mentions a limit doesn't count.
 */
const SCREEN_LINE =
  /^\s*(?:[⎿●⏺]\s*)?(You[’']ve (?:hit|reached) your .*|Claude usage limit reached.*|Login expired.*|Not logged in.*|OAuth token revoked.*|Invalid API key.*|API Error: 401.*|Please run \/login.*)$/;

export function limitFromScreen(rows: readonly string[]): { hit: LimitHit; line: string } | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = SCREEN_LINE.exec(rows[i] ?? '');
    const line = m?.[1]?.trim();
    if (!line) continue;
    const hit = limitFromText(line);
    if (hit) return { hit, line };
  }
  return null;
}

/**
 * When a limit Claude described is over: "8:30pm", "3pm" or "Nov 28, 8:30pm", read in
 * this machine's local time (Claude prints the machine's zone). Null when it can't tell.
 */
export function resetAt(resets: string | null, now: number): number | null {
  if (!resets) return null;
  const m = /^(?:([A-Z][a-z]{2}) (\d{1,2}),? )?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(resets.trim());
  if (!m) return null;
  let hour = Number(m[3]) % 12;
  if ((m[5] as string).toLowerCase() === 'pm') hour += 12;
  const min = Number(m[4] ?? 0);
  const d = new Date(now);
  if (m[1]) {
    const month = MONTHS.indexOf((m[1] as string).toLowerCase());
    if (month < 0) return null;
    const at = new Date(d.getFullYear(), month, Number(m[2]), hour, min).getTime();
    // "Jan 2" seen in late December is next year's.
    return at < now - 180 * 86_400_000 ? new Date(d.getFullYear() + 1, month, Number(m[2]), hour, min).getTime() : at;
  }
  const at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, min).getTime();
  return at <= now ? at + 86_400_000 : at;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
