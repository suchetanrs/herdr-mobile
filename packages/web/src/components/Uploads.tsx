import { useCallback, useEffect, useRef, useState } from 'react';
import { FsProblem, fileSize, uploadFile } from '../lib/files';
import { Icon } from './Icon';

type Status = 'waiting' | 'sending' | 'done' | 'failed' | 'cancelled';

interface Item {
  id: number;
  file: File;
  /** The folder it goes to (the one shown when it was picked). */
  dir: string;
  status: Status;
  sent: number;
  /** The name it was saved under (may differ: cleaned up or numbered). */
  saved?: string;
  error?: string;
}

/** Uploads, one file after another; `onDone` gets the folder and the saved names of each finished batch. */
export function useUploads(onDone: (dir: string, names: string[]) => void) {
  const [items, setItems] = useState<Item[]>([]);
  // The truth (the loop reads it between renders); state mirrors it for rendering.
  const itemsRef = useRef<Item[]>([]);
  const running = useRef<AbortController | null>(null);
  const nextId = useRef(1);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  const finished = useRef<Map<string, string[]>>(new Map());

  const update = useCallback((fn: (list: Item[]) => Item[]) => {
    itemsRef.current = fn(itemsRef.current);
    setItems(itemsRef.current);
  }, []);
  const patch = useCallback(
    (id: number, p: Partial<Item>) => update((list) => list.map((it) => (it.id === id ? { ...it, ...p } : it))),
    [update],
  );

  const pump = useCallback(async () => {
    if (running.current) return;
    for (;;) {
      const it = itemsRef.current.find((x) => x.status === 'waiting');
      if (!it) break;
      const ac = new AbortController();
      running.current = ac;
      patch(it.id, { status: 'sending', sent: 0, error: undefined });
      try {
        const r = await uploadFile(it.dir, it.file, (sent) => patch(it.id, { sent }), ac.signal);
        patch(it.id, { status: 'done', sent: it.file.size, saved: r.name });
        finished.current.set(it.dir, [...(finished.current.get(it.dir) ?? []), r.name]);
      } catch (e) {
        const cancelled = (e as Error).name === 'AbortError';
        patch(
          it.id,
          cancelled ? { status: 'cancelled' } : { status: 'failed', error: e instanceof FsProblem ? e.message : 'Upload failed' },
        );
      } finally {
        running.current = null;
      }
    }
    const batches = finished.current;
    finished.current = new Map();
    for (const [dir, names] of batches) doneRef.current(dir, names);
  }, [patch]);

  const add = useCallback(
    (dir: string, files: FileList | File[]) => {
      const fresh = Array.from(files).map((file) => ({ id: nextId.current++, file, dir, status: 'waiting' as const, sent: 0 }));
      if (fresh.length === 0) return;
      // Finished rows from an earlier batch make way for the new one.
      update((list) => [...list.filter((x) => x.status === 'waiting' || x.status === 'sending' || x.status === 'failed'), ...fresh]);
      void pump();
    },
    [pump, update],
  );

  const cancel = useCallback(() => {
    update((list) => list.map((x) => (x.status === 'waiting' ? { ...x, status: 'cancelled' } : x)));
    running.current?.abort();
  }, [update]);

  const retry = useCallback(
    (id: number) => {
      update((list) => list.map((x) => (x.id === id ? { ...x, status: 'waiting', sent: 0, error: undefined } : x)));
      void pump();
    },
    [pump, update],
  );

  const clear = useCallback(() => update((list) => list.filter((x) => x.status === 'sending' || x.status === 'waiting')), [update]);

  // Leaving the Files screen stops what is still going (nothing would show it).
  useEffect(
    () => () => {
      itemsRef.current = itemsRef.current.map((x) => (x.status === 'waiting' ? { ...x, status: 'cancelled' } : x));
      running.current?.abort();
    },
    [],
  );

  return { items, add, cancel, retry, clear };
}

const pct = (it: Item) => (it.file.size > 0 ? Math.min(100, Math.floor((it.sent / it.file.size) * 100)) : 0);

/** The upload rows: name, progress, the saved name (if it changed), failures with Retry; Cancel / dismiss. */
export function UploadList({ uploads }: { uploads: ReturnType<typeof useUploads> }) {
  const { items, cancel, retry, clear } = uploads;
  if (items.length === 0) return null;
  const busy = items.some((x) => x.status === 'sending' || x.status === 'waiting');
  const done = items.filter((x) => x.status === 'done').length;
  const failed = items.filter((x) => x.status === 'failed').length;
  const title = busy
    ? `Uploading ${Math.min(done + 1, items.length)} of ${items.length}`
    : `Uploaded ${done} of ${items.length}${failed ? ` · ${failed} failed` : ''}`;
  return (
    <section className="list-card up-list" aria-label="Uploads">
      <div className="up-head">
        <Icon name={busy ? 'spinner' : 'upload'} size={15} spin={busy} />
        <span className="up-title" role="status">
          {title}
        </span>
        {busy ? (
          <button type="button" className="link-btn" onClick={cancel}>
            Cancel
          </button>
        ) : (
          <button type="button" className="icon-btn sm" aria-label="Dismiss uploads" onClick={clear}>
            <Icon name="x" size={14} />
          </button>
        )}
      </div>
      {items.map((it) => (
        <div key={it.id} className={`up-row up-${it.status}`} data-status={it.status}>
          <span className="up-text">
            <span className="up-name">{it.file.name}</span>
            <span className="up-meta">
              {it.status === 'waiting' && `Waiting · ${fileSize(it.file.size)}`}
              {it.status === 'sending' && `${pct(it)}% of ${fileSize(it.file.size)}`}
              {it.status === 'done' && (it.saved && it.saved !== it.file.name ? `Done · saved as ${it.saved}` : 'Done')}
              {it.status === 'failed' && `Failed: ${it.error ?? 'upload failed'}`}
              {it.status === 'cancelled' && 'Cancelled'}
            </span>
            {it.status === 'sending' && (
              <span className="up-bar" aria-hidden="true">
                <span style={{ width: `${pct(it)}%` }} />
              </span>
            )}
          </span>
          {it.status === 'done' && <Icon name="check" size={16} className="up-ok" />}
          {(it.status === 'failed' || it.status === 'cancelled') && !busy && (
            <button type="button" className="btn btn-small up-retry" onClick={() => retry(it.id)}>
              Retry
            </button>
          )}
        </div>
      ))}
    </section>
  );
}
