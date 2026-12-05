import { randomUUID } from 'node:crypto';
import type { AttentionAlert, LimitKind } from '@herdr-mobile/protocol';
import type { LimitEvent } from './watcher.js';

/** The same words in the web app and on ntfy; nothing personal (no names or places). */
export const LIMIT_TITLES: Readonly<Record<LimitKind, string>> = {
  session: '🚨 CLAUDE USAGE LIMIT REACHED',
  weekly: '🚨 CLAUDE WEEKLY LIMIT REACHED',
  logout: '🚨 CLAUDE LOGGED OUT',
};

export function limitAlert(e: LimitEvent, at: number): AttentionAlert {
  return {
    id: randomUUID(),
    kind: 'limit',
    limit: e.hit.kind,
    terminalId: e.terminalId,
    title: LIMIT_TITLES[e.hit.kind],
    body: `Open Herdr to see which.${e.hit.resets ? ` Resets ${e.hit.resets}.` : ''}`,
    level: 'error',
    turn: 0,
    at,
  };
}
