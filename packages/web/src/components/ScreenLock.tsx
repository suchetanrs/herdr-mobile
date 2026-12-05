import { useEffect, useState } from 'react';
import { useSelector, useServices } from '../hooks/app';
import { screenAction } from '../lib/screen';
import { Icon } from './Icon';
import { SheetLayer } from './Sheet';

/** How long a tap waits for the laptop to report the new state before giving up on the spinner. */
const PENDING_MS = 6000;

/**
 * The words for the lock state. A remote session (GNOME Remote Login / RDP) is named as such: the laptop's own
 * screen is separate from it (it shows the login screen).
 */
export function screenLabels(locked: boolean, remote: boolean) {
  const what = remote ? 'Remote session' : 'Laptop screen';
  return {
    aria: locked ? `${what} locked. Unlock it` : `${what} unlocked. Lock it`,
    title: `${remote ? 'Remote session' : 'Screen'} ${locked ? 'locked' : 'unlocked: tap to lock'}`,
    banner: remote ? 'Remote session is unlocked' : 'Laptop is unlocked',
    warn: remote ? 'Anyone viewing the remote session will see the desktop.' : 'Anyone at the laptop will see the desktop.',
  };
}

/** The laptop's lock state (null: the bridge can't tell) and the lock/unlock action with its pending state. */
function useScreenLock() {
  const screen = useSelector((s) => s.world.screen ?? null);
  const { toasts } = useServices();
  const [pending, setPending] = useState<boolean | null>(null);
  const locked = screen?.locked ?? null;
  const remote = screen?.remote === true;

  useEffect(() => {
    if (pending === null) return;
    if (locked === pending) {
      setPending(null);
      return;
    }
    const id = setTimeout(() => setPending(null), PENDING_MS);
    return () => clearTimeout(id);
  }, [pending, locked]);

  const act = async (action: 'lock' | 'unlock') => {
    setPending(action === 'lock');
    try {
      await screenAction(action);
    } catch (e) {
      setPending(null);
      toasts.show(
        {
          id: `screen-${Date.now()}`,
          title: action === 'lock' ? 'Couldn’t lock the screen' : 'Couldn’t unlock the screen',
          body: (e as Error).message,
          level: 'error',
          terminalId: null,
        },
        5000,
      );
    }
  };
  return { locked, remote, pending, act };
}

/**
 * The laptop's screen lock, live: a calm green padlock while it is locked, a filled red pulsing "Unlocked" pill while
 * it is unlocked (the word hides on narrow bars; the banner carries it). Unlocked: a tap locks it at once. Locked: a tap
 * asks first, then unlocks. Hidden when the bridge can't tell.
 */
export function ScreenLockButton({ size = 18 }: { size?: number }) {
  const { locked, remote, pending, act } = useScreenLock();
  const [asking, setAsking] = useState(false);
  if (locked === null) return null;

  const words = screenLabels(locked, remote);
  return (
    <>
      <button
        type="button"
        className={`icon-btn screen-lock ${locked ? 'is-locked' : 'is-unlocked'}`}
        aria-label={words.aria}
        title={words.title}
        aria-busy={pending !== null}
        disabled={pending !== null}
        onClick={() => (locked ? setAsking(true) : act('lock'))}
      >
        <span className="screen-lock-pill">
          {pending !== null ? <Icon name="spinner" size={size - 2} spin /> : <Icon name={locked ? 'lock' : 'lock-open'} size={size} />}
          {!locked && <span className="screen-lock-text">Unlocked</span>}
        </span>
      </button>
      {asking && (
        <UnlockSheet
          warn={words.warn}
          onCancel={() => setAsking(false)}
          onUnlock={() => {
            setAsking(false);
            void act('unlock');
          }}
        />
      )}
    </>
  );
}

/** While the laptop is unlocked: a slim red bar under the top bar on every screen, with a one-tap "Lock now". */
export function UnlockedBanner() {
  const { locked, remote, pending, act } = useScreenLock();
  if (locked !== false) return null;
  return (
    <div className="banner unlocked-banner" role="alert">
      <Icon name="lock-open" size={14} />
      <span className="banner-text">{screenLabels(false, remote).banner}</span>
      <button type="button" className="banner-btn" disabled={pending !== null} aria-busy={pending !== null} onClick={() => act('lock')}>
        {pending !== null ? <Icon name="spinner" size={12} spin /> : 'Lock now'}
      </button>
    </div>
  );
}

function UnlockSheet({ warn, onCancel, onUnlock }: { warn: string; onCancel: () => void; onUnlock: () => void }) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onCancel]);
  return (
    <SheetLayer className="add-backdrop" onDismiss={onCancel}>
      <div className="sheet add-sheet branch-sheet unlock-sheet" role="alertdialog" aria-modal="true" aria-label="Unlock screen?">
        <header className="sheet-head">
          <span className="add-head">
            <span className="sheet-title">Unlock screen?</span>
          </span>
          <span className="spacer" />
          <button type="button" className="icon-btn sm" aria-label="Close" onClick={onCancel}>
            <Icon name="x" size={16} />
          </button>
        </header>
        <div className="branch-body">
          <p className="unlock-warn">{warn}</p>
          <div className="branch-actions">
            <button type="button" className="btn btn-small" onClick={onCancel}>
              Cancel
            </button>
            <button type="button" className="btn btn-small btn-primary" onClick={onUnlock}>
              <Icon name="lock-open" size={14} />
              Unlock
            </button>
          </div>
        </div>
      </div>
    </SheetLayer>
  );
}
