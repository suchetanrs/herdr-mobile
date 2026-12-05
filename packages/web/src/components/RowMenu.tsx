import { type SpaceView, type TerminalView, unreadSeenTurn } from '@herdr-mobile/protocol';
import { useEffect, useState } from 'react';
import { useServices, useWorld } from '../hooks/app';
import { setArchived } from '../lib/archive';
import { watchLongPress } from '../lib/longpress';
import { UNPLACED } from '../lib/model';
import { Icon } from './Icon';

const WIDTH = 210;
const ITEM = 50;
const SPACE = 'space:';

type Item = { key: string; label: string; icon: 'mail' | 'archive' | 'archive-restore'; run: () => void };

/**
 * Hold a row (or right-click it). An agent: "Mark as unread" (the bridge lowers its `herdr.seen` to turn - 1, so it
 * shows done everywhere) when it is finished and seen, and "Archive" / "Restore" (its space archived: "Restore space").
 * A space: "Archive space" / "Restore space". Archiving is visual only and syncs with Herdr desktop's my-spaces and
 * my-agents. Rows opt in with `data-press={pressId(t)}` or `data-press={spacePressId(s)}`.
 */
export function RowMenu() {
  const { conn, toasts } = useServices();
  const world = useWorld();
  const [at, setAt] = useState<{ id: string; x: number; y: number } | null>(null);
  useEffect(() => watchLongPress(document, (id, x, y) => setAt({ id, x, y })), []);
  useEffect(() => {
    if (!at) return;
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setAt(null);
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [at]);
  if (!at) return null;

  const archive = (kind: 'space' | 'agent', id: string, archived: boolean) => () => {
    setArchived({ kind, id, archived }).catch((e: Error) =>
      toasts.show(
        {
          id: `archive-${Date.now()}`,
          title: archived ? 'Couldn’t archive that' : 'Couldn’t restore that',
          body: e.message,
          level: 'error',
          terminalId: null,
        },
        5000,
      ),
    );
  };
  const items: Item[] = [];
  if (at.id.startsWith(SPACE)) {
    const s = world.spaces[at.id.slice(SPACE.length)];
    if (!s) return null;
    items.push(
      s.archived
        ? { key: 'restore-space', label: 'Restore space', icon: 'archive-restore', run: archive('space', s.id, false) }
        : { key: 'archive-space', label: 'Archive space', icon: 'archive', run: archive('space', s.id, true) },
    );
  } else {
    const t = world.terminals[at.id];
    if (!t) return null;
    const space = t.spaceId ? world.spaces[t.spaceId] : undefined;
    if (unreadSeenTurn(t) !== null)
      items.push({ key: 'unread', label: 'Mark as unread', icon: 'mail', run: () => conn.send({ t: 'unread', terminalId: t.id }) });
    if (t.archived) items.push({ key: 'restore', label: 'Restore', icon: 'archive-restore', run: archive('agent', t.id, false) });
    else if (!space?.archived) items.push({ key: 'archive', label: 'Archive', icon: 'archive', run: archive('agent', t.id, true) });
    if (space?.archived)
      items.push({ key: 'restore-space', label: 'Restore space', icon: 'archive-restore', run: archive('space', space.id, false) });
  }
  // Below the finger (so it isn't under it), kept on screen.
  const height = 14 + ITEM * items.length;
  const left = Math.max(8, Math.min(at.x - WIDTH / 2, window.innerWidth - WIDTH - 8));
  const top = at.y + 12 + height < window.innerHeight - 8 ? at.y + 12 : Math.max(8, at.y - 12 - height);
  return (
    <div className="unread-backdrop" role="presentation" onPointerDown={(e) => e.target === e.currentTarget && setAt(null)}>
      <div className="menu unread-menu" role="menu" style={{ left, top, width: WIDTH }}>
        {items.map((it) => (
          <button
            key={it.key}
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              it.run();
              setAt(null);
            }}
          >
            <Icon name={it.icon} size={16} />
            <span className="menu-item-text">{it.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/** An agent row's `data-press` value (top-level terminals; sub-agents follow their parent). */
export function pressId(t: Pick<TerminalView, 'id' | 'parent'>): string | undefined {
  return t.parent ? undefined : t.id;
}

/** A space row's `data-press` value (not the made-up "Not in a space"). */
export const spacePressId = (s: Pick<SpaceView, 'id'>) => (s.id === UNPLACED ? undefined : `${SPACE}${s.id}`);
