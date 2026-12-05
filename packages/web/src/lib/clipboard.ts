import type { ClipboardResult } from '@herdr-mobile/protocol';
import { call } from './spaces';

/** The laptop's clipboard text, read now (throws with the bridge's message when it couldn't be read). */
export const laptopClipboard = (fetcher?: typeof fetch) => call<ClipboardResult>('/api/clipboard', {}, fetcher);
