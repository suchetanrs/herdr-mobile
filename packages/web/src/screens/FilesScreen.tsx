import { FS_TEXT_MAX, type FsEntry, type FsFile, type FsListing, isTextKind, viewableOf } from '@herdr-mobile/protocol';
import { type FormEvent, type KeyboardEvent, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../components/Icon';
import { BackButton, Screen } from '../components/Screen';
import { UploadList, useUploads } from '../components/Uploads';
import { ZipSheet } from '../components/ZipSheet';
import { shallowEqual, useSelector } from '../hooks/app';
import { useTapFocus } from '../hooks/gestures';
import {
  completeFrom,
  crumbs,
  downloadUrl,
  FsProblem,
  fileSize,
  joinPath,
  lookup,
  modified,
  startDownload,
  tildePath,
  typedToPath,
} from '../lib/files';
import { spaceFolders, spaceOf } from '../lib/model';
import { back, navigate } from '../lib/router';
import { load, save } from '../lib/storage';
import type { AppState } from '../lib/store';
import { FileViewer } from '../views/lazy';

const LAST_DIR = 'files.dir';
const SHOW_HIDDEN = 'files.hidden';

/** How the viewer shows a file, or null (tap downloads it): text too big for the viewer downloads too. */
const viewerFor = (name: string, size: number | null) => {
  const v = viewableOf(name);
  return v && isTextKind(v.kind) && (size ?? 0) > FS_TEXT_MAX ? null : v;
};
const openViewer = (path: string, space?: string) => navigate({ name: 'files', view: path, ...(space ? { space } : {}) });

function Row({
  dir,
  e,
  now,
  fresh,
  onOpen,
  onView,
  onZip,
}: {
  dir: string;
  e: FsEntry;
  now: number;
  /** Just uploaded: highlighted for a moment. */
  fresh: boolean;
  onOpen: (path: string) => void;
  onView: (path: string) => void;
  onZip: (path: string, name: string) => void;
}) {
  const full = joinPath(dir, e.name);
  const when = modified(e.mtime, now);
  // Git ignores it: dimmed (as in the desktop's Files panel), otherwise the same row.
  const cls = (base: string) => `${base}${e.ignored ? ' fs-ignored' : ''}${fresh ? ' fs-fresh' : ''}`;
  if (e.kind === 'dir') {
    // Tap the row to open it; the download button zips it (a link to a folder isn't followed, so it has none).
    return (
      <div className={cls('fs-row fs-viewable')}>
        <button type="button" className="fs-open" onClick={() => onOpen(full)} aria-label={`Open ${e.name}`}>
          <Icon name="folder" size={18} className="fs-icon fs-dir" />
          <span className="fs-text">
            <span className="fs-name">{e.name}</span>
            <span className="fs-meta">{[e.link ? 'Link' : '', when].filter(Boolean).join(' · ')}</span>
          </span>
          <Icon name="chevron-right" size={16} className="chev" />
        </button>
        {!e.link && (
          <button
            type="button"
            className="fs-dl"
            onClick={() => onZip(full, e.name)}
            aria-label={`Download ${e.name} as a zip`}
            title="Download as zip"
          >
            <Icon name="download" size={17} />
          </button>
        )}
      </div>
    );
  }
  const viewable = e.kind === 'file' ? viewerFor(e.name, e.size) : null;
  if (viewable) {
    // Tap the row to view it; the download button still downloads.
    return (
      <div className={cls('fs-row fs-viewable')}>
        <button type="button" className="fs-open" onClick={() => onView(full)} aria-label={`Open ${e.name}`}>
          <Icon name={isTextKind(viewable.kind) ? 'file-text' : 'file'} size={18} className="fs-icon" />
          <span className="fs-text">
            <span className="fs-name">{e.name}</span>
            <span className="fs-meta">{[e.link ? 'Link' : '', fileSize(e.size), when].filter(Boolean).join(' · ')}</span>
          </span>
        </button>
        <a className="fs-dl" href={downloadUrl(full)} download={e.name} aria-label={`Download ${e.name}`} title="Download">
          <Icon name="download" size={17} />
        </a>
      </div>
    );
  }
  if (e.kind === 'file') {
    return (
      <a className={cls('fs-row')} href={downloadUrl(full)} download={e.name} aria-label={`Download ${e.name}`}>
        <Icon name="file" size={18} className="fs-icon" />
        <span className="fs-text">
          <span className="fs-name">{e.name}</span>
          <span className="fs-meta">{[e.link ? 'Link' : '', fileSize(e.size), when].filter(Boolean).join(' · ')}</span>
        </span>
        <span className="fs-dl" aria-hidden="true">
          <Icon name="download" size={17} />
        </span>
      </a>
    );
  }
  return (
    <div className={cls('fs-row fs-other')}>
      <Icon name="file" size={18} className="fs-icon" />
      <span className="fs-text">
        <span className="fs-name">{e.name}</span>
        <span className="fs-meta">{e.link ? 'Broken link' : 'Not a regular file'}</span>
      </span>
    </div>
  );
}

/**
 * The computer's files: a path bar (type or paste a folder to open it, or a file to download it),
 * the path as tappable parts, then the folder: folders first, tap one to open it, tap a file to download it
 * (or, for videos, audio, images, PDFs and Markdown, to open it in the viewer).
 * Starts in the last folder shown on this device, else the home folder; opened from a space (`space`), in
 * that space's folder instead (and the device's last folder is left alone). Entries git ignores are dimmed.
 * Upload (top right of the tools row) sends picked files into the folder shown, one after another.
 */
export function FilesScreen({
  embedded = false,
  view,
  space,
}: {
  embedded?: boolean;
  view?: string | undefined;
  space?: string | undefined;
}) {
  const selectSpace = useCallback(
    (st: AppState) =>
      space
        ? { folders: spaceFolders(st.view, space).join('\0'), name: spaceOf(st.view, space)?.name ?? '', ready: st.view.core.connected }
        : null,
    [space],
  );
  const from = useSelector(selectSpace, shallowEqual);
  const [listing, setListing] = useState<FsListing | null>(null);
  const [problem, setProblem] = useState<FsProblem | null>(null);
  const [loading, setLoading] = useState(false);
  const [more, setMore] = useState(false);
  const [hidden, setHidden] = useState(() => load<boolean>(SHOW_HIDDEN, false));
  const [typed, setTyped] = useState('');
  const [fetched, setFetched] = useState<FsFile | null>(null);
  const [zip, setZip] = useState<{ path: string; name: string } | null>(null);
  const [zipped, setZipped] = useState<string | null>(null);
  // Full paths of files just uploaded (highlighted after the refresh).
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const picker = useRef<HTMLInputElement | null>(null);
  const seq = useRef(0);
  // Bumped on every edit of the path bar: a folder that finishes loading doesn't overwrite what was typed meanwhile.
  const edits = useRef(0);
  const input = useRef<HTMLInputElement | null>(null);
  const tapFocus = useTapFocus<HTMLInputElement>();
  const inputRef = useCallback(
    (el: HTMLInputElement | null) => {
      input.current = el;
      tapFocus(el);
    },
    [tapFocus],
  );
  const now = Date.now();
  const crumbBar = useRef<HTMLElement | null>(null);
  const shownPath = listing?.path;
  // The path's end (the folder shown) is what matters: keep the crumbs scrolled to it.
  useEffect(() => {
    const el = crumbBar.current;
    if (el && shownPath !== undefined) el.scrollLeft = el.scrollWidth;
  }, [shownPath]);

  const open = useCallback(async (target: string, opts: { hidden: boolean; fallbacks?: string[]; fromBar?: boolean }) => {
    const mine = ++seq.current;
    const editsAtStart = edits.current;
    setLoading(true);
    try {
      const r = await lookup(target, { hidden: opts.hidden });
      if (mine !== seq.current) return;
      setProblem(null);
      if (r.kind === 'dir') {
        setListing(r);
        setFetched(null);
        setZipped(null);
        if (opts.fromBar || edits.current === editsAtStart) setTyped(tildePath(r.path, r.home));
        if (!spaceRef.current) save(LAST_DIR, r.path);
        if (opts.fromBar) input.current?.blur();
      } else if (r.downloadable && viewerFor(r.name, r.size)) {
        setFetched(null);
        if (opts.fromBar) input.current?.blur();
        openViewer(r.path, spaceRef.current);
      } else {
        setFetched(r);
        if (r.downloadable) startDownload(r.path, r.name);
      }
    } catch (e) {
      if (mine !== seq.current) return;
      const [next, ...rest] = opts.fallbacks ?? [];
      if (next) {
        // The remembered (or the space's) folder is gone, or private now: the next one (in the end, home).
        void openRef.current(next, { hidden: opts.hidden, fallbacks: rest });
        return;
      }
      setFetched(null);
      setProblem(e instanceof FsProblem ? e : new FsProblem((e as Error).message, 'not-found'));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, []);
  const openRef = useRef(open);
  openRef.current = open;
  const spaceRef = useRef(space);
  spaceRef.current = space;

  // The first folder, once: the space's (when the world knows it), else the last one shown here, else home.
  const started = useRef(false);
  const spaceFolderList = from?.folders;
  const worldReady = from?.ready;
  useEffect(() => {
    if (started.current) return;
    const showHidden = load<boolean>(SHOW_HIDDEN, false);
    if (space) {
      const list = spaceFolderList ? spaceFolderList.split('\0') : [];
      if (list.length === 0 && !worldReady) return; // the world isn't here yet
      started.current = true;
      const [first, ...rest] = [...list, '~'];
      void open(first ?? '~', { hidden: showHidden, fallbacks: rest });
      return;
    }
    started.current = true;
    const last = load<string | null>(LAST_DIR, null);
    void open(last ?? '~', { hidden: showHidden, fallbacks: last !== null ? ['~'] : [] });
  }, [open, space, spaceFolderList, worldReady]);

  const go = (target: string) => void open(target, { hidden });
  const where = listing?.path ?? null;
  const whereRef = useRef(where);
  whereRef.current = where;
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;

  // A batch landed: show it (refresh the folder if it is still the one shown) and highlight the new files.
  const uploads = useUploads((dir, names) => {
    setFresh(new Set(names.map((n) => joinPath(dir, n))));
    if (whereRef.current === dir) void openRef.current(dir, { hidden: hiddenRef.current || names.some((n) => n.startsWith('.')) });
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again once the refreshed listing shows the new rows
  useEffect(() => {
    if (fresh.size === 0) return;
    document.querySelector('.fs-fresh')?.scrollIntoView?.({ block: 'nearest' });
    const t = setTimeout(() => setFresh(new Set()), 6000);
    return () => clearTimeout(t);
  }, [fresh, listing]);
  const onPicked = () => {
    const el = picker.current;
    if (el?.files?.length && where) uploads.add(where, el.files);
    if (el) el.value = '';
  };

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const t = typedToPath(typed, where);
    void open(t === '' ? '~' : t, { hidden, fromBar: true });
  };

  const toggleHidden = () => {
    const next = !hidden;
    setHidden(next);
    save(SHOW_HIDDEN, next);
    if (where) void open(where, { hidden: next });
  };

  const loadMore = async () => {
    if (!listing || more) return;
    setMore(true);
    const mine = seq.current;
    try {
      const r = await lookup(listing.path, { hidden, offset: listing.offset + listing.entries.length });
      if (mine !== seq.current || r.kind !== 'dir') return;
      setListing({ ...r, offset: listing.offset, entries: [...listing.entries, ...r.entries] });
    } catch (e) {
      if (mine === seq.current) setProblem(e instanceof FsProblem ? e : null);
    } finally {
      setMore(false);
    }
  };

  // Tab completes the last part of the path from its folder (like a shell).
  const onKeyDown = async (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Tab' || e.shiftKey || !typed) return;
    e.preventDefault();
    const cut = typed.lastIndexOf('/');
    const dirPart = cut >= 0 ? typed.slice(0, cut + 1) : '';
    const folder = typedToPath(dirPart || '.', where);
    const part = typed.slice(cut + 1);
    try {
      const r = await lookup(folder === '.' ? '~' : folder, { hidden: hidden || part.startsWith('.') });
      if (r.kind !== 'dir') return;
      const done = completeFrom(typed, r.entries);
      if (done) setTyped(done);
    } catch {}
  };

  const parts = listing ? crumbs(listing.path) : [];
  const shown = listing?.entries ?? [];
  const left = listing ? listing.total - listing.offset - shown.length : 0;

  const body = (
    <div className="fs-page">
      <div className="fs-bar">
        <form className="fs-path" onSubmit={submit}>
          <label className="field">
            <Icon name="folder" size={16} />
            <input
              ref={inputRef}
              type="text"
              inputMode="url"
              enterKeyHint="go"
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              placeholder="Type or paste a path"
              aria-label="Path"
              value={typed}
              maxLength={4096}
              onChange={(e) => {
                edits.current++;
                setTyped(e.target.value);
              }}
              onKeyDown={onKeyDown}
              onFocus={(e) => e.currentTarget.select()}
            />
          </label>
          {/* Never disabled: a disabled default button blocks Enter, so a path typed while a folder loads was dropped. */}
          <button type="submit" className="btn btn-small fs-go" aria-busy={loading} aria-label="Go">
            {loading ? <Icon name="spinner" size={14} spin /> : 'Go'}
          </button>
        </form>
        <div className="fs-tools">
          <button
            type="button"
            className="icon-btn sm"
            aria-label="Up one folder"
            title="Up one folder"
            disabled={!listing?.parent}
            onClick={() => listing?.parent && go(listing.parent)}
          >
            <Icon name="arrow-up" size={17} />
          </button>
          <button type="button" className="icon-btn sm" aria-label="Home folder" title="Home folder" onClick={() => go('~')}>
            <Icon name="home" size={16} />
          </button>
          <nav ref={crumbBar} className="fs-crumbs" aria-label="Folders in the path">
            {parts.map((c, i) => (
              <span key={c.path} className="fs-crumb-wrap">
                {i > 1 && <Icon name="chevron-right" size={12} className="fs-sep" />}
                <button
                  type="button"
                  className={`fs-crumb${i === parts.length - 1 ? ' on' : ''}`}
                  aria-current={i === parts.length - 1 ? 'page' : undefined}
                  onClick={() => go(c.path)}
                >
                  {c.label}
                </button>
              </span>
            ))}
          </nav>
          <button
            type="button"
            className={`fs-hidden${hidden ? ' on' : ''}`}
            aria-pressed={hidden}
            title="Show hidden files"
            onClick={toggleHidden}
          >
            <Icon name={hidden ? 'eye' : 'eye-off'} size={15} />
            <span>Hidden</span>
          </button>
          <button
            type="button"
            className="icon-btn fs-upload"
            aria-label="Upload files to this folder"
            title="Upload files to this folder"
            disabled={!listing}
            onClick={() => picker.current?.click()}
          >
            <Icon name="upload" size={18} />
          </button>
          {/* No accept filter: iOS offers Photo Library / Take Photo / Choose Files, Android its photo and file pickers. */}
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            onChange={onPicked}
            aria-hidden="true"
            tabIndex={-1}
            data-testid="fs-upload-input"
          />
        </div>
      </div>
      <div className={`scroll fs-list${loading ? ' loading' : ''}`}>
        {zipped && (
          <div className="fs-notice" role="status">
            <Icon name="download" size={16} />
            <span className="fs-notice-text">
              Zipping <b>{zipped}</b>: the download starts in a moment
            </span>
            <button type="button" className="icon-btn sm" aria-label="Dismiss" onClick={() => setZipped(null)}>
              <Icon name="x" size={14} />
            </button>
          </div>
        )}
        <UploadList uploads={uploads} />
        {fetched && (
          <div className="fs-notice" role="status">
            <Icon name={fetched.downloadable ? 'download' : 'ban'} size={16} />
            {fetched.downloadable ? (
              <>
                <span className="fs-notice-text">
                  Downloading <b>{fetched.name}</b> · {fileSize(fetched.size)}
                </span>
                <a className="link-btn" href={downloadUrl(fetched.path)} download={fetched.name}>
                  Again
                </a>
              </>
            ) : (
              <span className="fs-notice-text">
                <b>{fetched.name}</b> isn’t a regular file, so it can’t be downloaded
              </span>
            )}
          </div>
        )}
        {problem ? (
          <div className="state-card">
            <Icon
              name={problem.code === 'not-found' || problem.code === 'bad-path' ? 'alert' : problem.code === 'offline' ? 'offline' : 'ban'}
              size={22}
            />
            <h3>
              {problem.code === 'denied'
                ? 'Permission denied'
                : problem.code === 'private'
                  ? 'Private'
                  : problem.code === 'not-found'
                    ? 'Not found'
                    : problem.code === 'offline'
                      ? 'Offline'
                      : 'Can’t open that'}
            </h3>
            <p>{problem.message}</p>
            <button type="button" className="btn btn-small" onClick={() => go(where ?? '~')}>
              {where ? 'Back to the folder' : 'Home folder'}
            </button>
          </div>
        ) : !listing ? (
          <div className="ns-hint ns-loading">
            <Icon name="spinner" size={14} spin /> Loading…
          </div>
        ) : shown.length === 0 ? (
          <div className="state-card">
            <Icon name="folder-open" size={22} />
            <h3>Empty folder</h3>
            {listing.hidden > 0 && (
              <>
                <p>{listing.hidden === 1 ? '1 hidden item' : `${listing.hidden} hidden items`}</p>
                <button type="button" className="btn btn-small" onClick={toggleHidden}>
                  Show hidden files
                </button>
              </>
            )}
          </div>
        ) : (
          <>
            <div className="list-card fs-entries">
              {shown.map((e) => (
                <Row
                  key={e.name}
                  dir={listing.path}
                  e={e}
                  now={now}
                  fresh={fresh.has(joinPath(listing.path, e.name))}
                  onOpen={go}
                  onView={(p) => openViewer(p, space)}
                  onZip={(p, n) => setZip({ path: p, name: n })}
                />
              ))}
            </div>
            {left > 0 && (
              <button type="button" className="btn btn-small fs-more" onClick={loadMore} disabled={more}>
                {more ? <Icon name="spinner" size={14} spin /> : null}
                Show {Math.min(left, 500)} more of {left}
              </button>
            )}
            <p className="fs-foot">
              {listing.total === 1 ? '1 item' : `${listing.total} items`}
              {listing.hidden > 0 && ` · ${listing.hidden} hidden`}
              {listing.truncated && ' · very large folder: only the first ones are listed'}
            </p>
          </>
        )}
      </div>
      {zip && (
        <ZipSheet
          path={zip.path}
          name={zip.name}
          onClose={() => setZip(null)}
          onStarted={() => {
            setZipped(zip.name);
            setZip(null);
          }}
        />
      )}
    </div>
  );
  const viewer = view ? (
    <Suspense fallback={null}>
      <FileViewer key={view} path={view} onClose={() => back(space ? { name: 'files', space } : { name: 'files' })} />
    </Suspense>
  ) : null;
  if (embedded)
    return (
      <div className="main-page">
        {body}
        {viewer}
      </div>
    );
  return (
    <Screen
      className="fs-screen"
      bar={
        <header className="topbar">
          <BackButton onClick={() => back(space ? { name: 'space', spaceId: space } : { name: 'spaces' })} />
          {from?.name ? (
            <span className="topbar-stack">
              <span className="topbar-title">Files</span>
              <span className="topbar-sub">{from.name}</span>
            </span>
          ) : (
            <span className="topbar-title">Files</span>
          )}
        </header>
      }
    >
      {body}
      {viewer}
    </Screen>
  );
}
