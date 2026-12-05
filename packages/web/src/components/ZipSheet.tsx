import { FS_ZIP_WARN_BYTES, type FsZipPlan } from '@herdr-mobile/protocol';
import { useEffect, useState } from 'react';
import { FsProblem, fileSize, startDownload, zipPlan, zipUrl } from '../lib/files';
import { Icon } from './Icon';
import { SheetLayer } from './Sheet';

const count = (n: number) => (n === 1 ? '1 file' : `${n.toLocaleString()} files`);

/**
 * Download a folder as a zip: the folder's file count and size first (counted by the bridge), with "Leave out
 * gitignored files" (on by default) when the folder is in a git repo, and a warning when it is big. There is no size
 * limit: when counting stops early the sheet says "at least" and Download stays on. Download starts the browser's
 * own download of the zip.
 */
export function ZipSheet({ path, name, onClose, onStarted }: { path: string; name: string; onClose: () => void; onStarted: () => void }) {
  const [skipIgnored, setSkipIgnored] = useState(true);
  const [plan, setPlan] = useState<FsZipPlan | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    setPlan(null);
    setProblem(null);
    zipPlan(path, skipIgnored, ac.signal).then(
      (p) => !ac.signal.aborted && setPlan(p),
      (e: unknown) => !ac.signal.aborted && setProblem(e instanceof FsProblem ? e.message : 'Couldn’t count the files'),
    );
    return () => ac.abort();
  }, [path, skipIgnored]);

  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose]);

  // The toggle shows once the bridge has said the folder is in a git repo (and stays while a recount runs).
  const [inRepo, setInRepo] = useState(false);
  useEffect(() => {
    if (plan) setInRepo(plan.inRepo);
  }, [plan]);

  const download = () => {
    startDownload(path, `${name}.zip`, zipUrl(path, skipIgnored && inRepo));
    onStarted();
  };

  return (
    <SheetLayer className="add-backdrop" onDismiss={onClose}>
      <div className="sheet add-sheet branch-sheet zip-sheet" role="dialog" aria-modal="true" aria-label={`Download ${name} as a zip`}>
        <header className="sheet-head">
          <span className="add-head">
            <span className="sheet-title">Download as zip</span>
            <span className="add-folder zip-title">{name}</span>
          </span>
          <span className="spacer" />
          <button type="button" className="icon-btn sm" aria-label="Close" onClick={onClose}>
            <Icon name="x" size={16} />
          </button>
        </header>
        <div className="branch-body">
          <p className="zip-count" role="status" aria-live="polite">
            {problem ? (
              <span className="zip-bad">{problem}</span>
            ) : !plan ? (
              <>
                <Icon name="spinner" size={14} spin /> Counting…
              </>
            ) : (
              <>
                <b>
                  {plan.truncated ? 'At least ' : ''}
                  {count(plan.files)}
                </b>{' '}
                · {fileSize(plan.bytes)}
                {plan.truncated ? '+' : ''}
                {plan.skipped > 0 && <span className="zip-sub"> · {plan.skipped} links or special files left out</span>}
              </>
            )}
          </p>
          {inRepo && (
            <label className="setting zip-toggle">
              <span className="setting-text">
                <span>Leave out gitignored files</span>
                <span className="setting-hint">Also leaves out .git</span>
              </span>
              <input type="checkbox" className="switch" checked={skipIgnored} onChange={(e) => setSkipIgnored(e.target.checked)} />
            </label>
          )}
          {plan && plan.bytes > FS_ZIP_WARN_BYTES && (
            <p className="zip-warn" role="note">
              <Icon name="alert" size={14} /> That’s a big download ({fileSize(plan.bytes)}
              {plan.truncated ? '+' : ''}): it may take a while and use a lot of data.
            </p>
          )}
          <div className="branch-actions">
            <button type="button" className="btn btn-small" onClick={onClose}>
              Cancel
            </button>
            <button type="button" className="btn btn-small btn-primary" disabled={!plan} onClick={download}>
              <Icon name="download" size={14} />
              Download
            </button>
          </div>
        </div>
      </div>
    </SheetLayer>
  );
}
