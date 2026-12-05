import type { ScreenAction, ScreenActionResult } from '@herdr-mobile/protocol';
import { call } from './spaces';

/** Locks or unlocks the laptop's screen (the bridge logs who asked). */
export const screenAction = (action: ScreenAction, fetcher?: typeof fetch) =>
  call<Extract<ScreenActionResult, { ok: true }>>(`/api/screen/${action}`, { method: 'POST', body: '{}' }, fetcher);
