import type { TerminalView, World } from './world.js';

/*
 * Archive / Restore (visual only: archived spaces and agents keep running and still alert; lists fold them
 * into an "Archived" section). Shared with Herdr desktop's my-spaces and my-agents mods through one small
 * JSON file the bridge watches (~/.local/state/herdr-mobile/archived.json, ARCHIVE_FILE_VERSION).
 */

/** `POST /api/archive`: archive (`archived: true`) or restore a space (by space id) or an agent (by terminal address). */
export interface ArchiveRequest {
  kind: 'space' | 'agent';
  id: string;
  archived: boolean;
}

export type ArchiveResult = { ok: true } | { error: string };

/** The shared file's `version`. */
export const ARCHIVE_FILE_VERSION = 1;

/** Shown as archived: archived itself, under an archived agent (sub-agents), or in an archived space. */
export function isArchived(world: Pick<World, 'spaces' | 'terminals'>, t: TerminalView): boolean {
  let cur: TerminalView | undefined = t;
  for (let i = 0; cur && i < 10; i++) {
    if (cur.archived) return true;
    if (cur.spaceId && world.spaces[cur.spaceId]?.archived) return true;
    cur = cur.parent ? world.terminals[cur.parent] : undefined;
  }
  return false;
}
