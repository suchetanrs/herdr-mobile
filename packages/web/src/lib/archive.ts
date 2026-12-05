import type { ArchiveRequest } from '@herdr-mobile/protocol';
import { call } from './spaces';

/** Archives or restores a space or an agent (visual only; Herdr desktop's my-spaces/my-agents follow). */
export const setArchived = (req: ArchiveRequest, fetcher?: typeof fetch) =>
  call<{ ok: true }>('/api/archive', { method: 'POST', body: JSON.stringify(req) }, fetcher);
