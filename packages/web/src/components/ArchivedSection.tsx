import { type ReactNode, useState } from 'react';
import { load, save } from '../lib/storage';
import { Icon } from './Icon';

/**
 * "Archived N" at the bottom of a list (Archive / Restore, visual only): folded until tapped, remembered per list on
 * this device (`where`); its rows greyed. Nothing when the list has nothing archived.
 */
export function ArchivedSection({ where, count, children }: { where: string; count: number; children: ReactNode }) {
  const [open, setOpen] = useState(() => load<boolean>(`archived.${where}`, false));
  if (count === 0) return null;
  return (
    <section className={`archived-section${open ? ' open' : ''}`}>
      <button
        type="button"
        className="archived-head"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          save(`archived.${where}`, !open);
        }}
      >
        <Icon name="archive" size={13} />
        <span>Archived</span>
        <span className="section-count">{count}</span>
        <span className="spacer" />
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} />
      </button>
      {open && <div className="archived-body">{children}</div>}
    </section>
  );
}
