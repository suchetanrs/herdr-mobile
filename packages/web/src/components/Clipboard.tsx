import type { ClipboardResult } from '@herdr-mobile/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { laptopClipboard } from '../lib/clipboard';
import { copyText } from '../lib/copy';
import { fileSize } from '../lib/files';
import { Icon } from './Icon';
import { SheetLayer } from './Sheet';

type Shown = { kind: 'loading' } | { kind: 'result'; result: ClipboardResult } | { kind: 'failed'; message: string };

/**
 * The laptop's clipboard on the phone: its text (selectable), the byte count, Refresh, and Copy, which puts it on the
 * phone's clipboard (over plain HTTP too: lib/copy.ts). Read once when it opens and on Refresh, never in the background.
 */
export function ClipboardSheet({ onClose }: { onClose: () => void }) {
  const [shown, setShown] = useState<Shown>({ kind: 'loading' });
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null);
  const seq = useRef(0);

  const load = useCallback(() => {
    const n = ++seq.current;
    setShown({ kind: 'loading' });
    setCopied(null);
    laptopClipboard().then(
      (result) => n === seq.current && setShown({ kind: 'result', result }),
      (e: unknown) => n === seq.current && setShown({ kind: 'failed', message: (e as Error).message || 'Couldn’t read the clipboard' }),
    );
  }, []);

  useEffect(() => {
    load();
    return () => {
      seq.current++;
    };
  }, [load]);

  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose]);

  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(null), 1600);
    return () => clearTimeout(id);
  }, [copied]);

  const result = shown.kind === 'result' ? shown.result : null;
  const text = result && 'text' in result ? result : null;

  return (
    <SheetLayer className="add-backdrop" onDismiss={onClose}>
      <div className="sheet add-sheet branch-sheet clip-sheet" role="dialog" aria-modal="true" aria-label="Laptop clipboard">
        <header className="sheet-head">
          <span className="sheet-title">Laptop clipboard</span>
          <span className="spacer" />
          <button type="button" className="icon-btn sm" aria-label="Close" onClick={onClose}>
            <Icon name="x" size={16} />
          </button>
        </header>
        <div className="branch-body">
          {text ? (
            <pre className="clip-text">{text.text}</pre>
          ) : (
            <p className={`clip-state${shown.kind === 'failed' || (result && 'error' in result) ? ' clip-bad' : ''}`} role="status">
              {shown.kind === 'loading' ? (
                <>
                  <Icon name="spinner" size={14} spin /> Reading the clipboard…
                </>
              ) : shown.kind === 'failed' ? (
                shown.message
              ) : result && 'error' in result ? (
                result.error
              ) : (
                'The laptop’s clipboard is empty.'
              )}
            </p>
          )}
          <div className="clip-meta">
            <span className="clip-bytes">
              {text ? `${text.bytes.toLocaleString()} bytes${text.bytes >= 1024 ? ` (${fileSize(text.bytes)})` : ''}` : ''}
              {text?.truncated ? ' · truncated to the first 1 MB' : ''}
            </span>
            <button type="button" className="btn btn-small" onClick={load} disabled={shown.kind === 'loading'}>
              <Icon name="refresh" size={14} />
              Refresh
            </button>
          </div>
          <button
            type="button"
            className="btn btn-primary clip-copy"
            disabled={!text}
            onClick={async () => {
              if (!text) return;
              // copyText first, inside the tap (the plain-HTTP fallback only works there).
              setCopied((await copyText(text.text)) ? 'ok' : 'failed');
            }}
          >
            <Icon name={copied === 'ok' ? 'check' : 'copy'} size={16} />
            {copied === 'ok' ? 'Copied' : copied === 'failed' ? 'Couldn’t copy' : 'Copy to this phone'}
          </button>
        </div>
      </div>
    </SheetLayer>
  );
}

/** The clipboard icon in the header: opens the laptop's clipboard. */
export function ClipboardButton({ size = 18 }: { size?: number }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="icon-btn" onClick={() => setOpen(true)} aria-label="Laptop clipboard" title="Laptop clipboard">
        <Icon name="clipboard" size={size} />
      </button>
      {open && <ClipboardSheet onClose={() => setOpen(false)} />}
    </>
  );
}
