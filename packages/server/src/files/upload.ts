import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { FsFailure } from './browse.js';

/** Longest file name most Linux filesystems take, in UTF-8 bytes. */
export const NAME_MAX_BYTES = 255;
/** A part after the last dot longer than this isn't treated as an extension (it is cut like the rest). */
const EXT_MAX_BYTES = 16;
/** "name (9999).ext" at most; past that the upload is refused. */
const MAX_NUMBER = 9999;

const bytesOf = (s: string) => Buffer.byteLength(s, 'utf8');

/** `s` cut to at most `max` UTF-8 bytes, never in the middle of a character. */
export function cutUtf8(s: string, max: number): string {
  if (bytesOf(s) <= max) return s;
  let out = '';
  let used = 0;
  for (const ch of s) {
    const b = bytesOf(ch);
    if (used + b > max) break;
    out += ch;
    used += b;
  }
  return out;
}

/** [stem, ".ext"] (".ext" may be ''): a leading dot (".bashrc") and over-long tails aren't extensions. */
function splitExt(name: string): [string, string] {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return [name, ''];
  const ext = name.slice(dot);
  return bytesOf(ext) > EXT_MAX_BYTES ? [name, ''] : [name.slice(0, dot), ext];
}

/** `stem + suffix + ext` within NAME_MAX_BYTES, cutting the stem (the extension is kept). */
function fit(stem: string, suffix: string, ext: string): string {
  return cutUtf8(stem, NAME_MAX_BYTES - bytesOf(suffix) - bytesOf(ext)) + suffix + ext;
}

/**
 * The file name to save an upload under, from what the phone sent, or null when nothing usable is left: the
 * last part only (after any `/` or `\`), control characters dropped, spaces around it trimmed, never `.` or
 * `..`, at most 255 UTF-8 bytes (cut before the extension).
 */
export function uploadName(raw: string): string | null {
  const base = raw.split(/[/\\]/).pop() ?? '';
  // biome-ignore lint/suspicious/noControlCharactersInRegex: dropping control characters is the point
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (clean === '' || clean === '.' || clean === '..') return null;
  const [stem, ext] = splitExt(clean);
  return fit(stem, '', ext);
}

/** "name.ext", then "name (1).ext", "name (2).ext"... (each within NAME_MAX_BYTES). */
export function numberedName(name: string, n: number): string {
  if (n === 0) return name;
  const [stem, ext] = splitExt(name);
  return fit(stem, ` (${n})`, ext);
}

/** The hidden file an upload is written to first, in the same folder (so the final step is a link/rename). */
export const tempName = (name: string) => `.${cutUtf8(name, 200)}.upload-${randomBytes(6).toString('hex')}`;

const errno = (e: unknown) => (e as NodeJS.ErrnoException).code;

/** A filesystem error while saving, as a refusal the page can show. */
export function uploadFailure(e: unknown): FsFailure {
  if (e instanceof FsFailure) return e;
  const code = errno(e);
  if (code === 'ENOSPC' || code === 'EDQUOT') return new FsFailure(507, 'no-space', 'The laptop’s disk is full');
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')
    return new FsFailure(403, 'denied', 'Permission denied: the bridge can’t write in that folder');
  if (code === 'ENOENT' || code === 'ENOTDIR') return new FsFailure(404, 'not-found', 'That folder is gone');
  return new FsFailure(500, 'not-found', 'Saving the file failed');
}

/**
 * Puts the finished temp file in place under the first free name ("name", "name (1)", ...) without ever
 * replacing anything: link() fails with EEXIST when the name is taken, whatever it is (file, folder, symlink).
 * Filesystems without hard links: the name is claimed with O_EXCL, then the temp file renamed over that claim.
 * Names `skip` says no to (the bridge's private files) are passed over. Returns the name used.
 */
export async function placeUpload(tmp: string, dir: string, name: string, skip: (full: string) => boolean): Promise<string> {
  let linkable = true;
  for (let n = 0; n <= MAX_NUMBER; n++) {
    const candidate = numberedName(name, n);
    const full = path.join(dir, candidate);
    if (skip(full)) continue;
    if (linkable) {
      try {
        await fs.promises.link(tmp, full);
        await fs.promises.unlink(tmp);
        return candidate;
      } catch (e) {
        const code = errno(e);
        if (code === 'EEXIST') continue;
        if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'EMLINK') throw e;
        linkable = false;
      }
    }
    let claim: fs.promises.FileHandle;
    try {
      claim = await fs.promises.open(
        full,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
        0o644,
      );
    } catch (e) {
      if (errno(e) === 'EEXIST') continue;
      throw e;
    }
    await claim.close();
    await fs.promises.rename(tmp, full);
    return candidate;
  }
  throw new FsFailure(409, 'bad-name', 'Too many files with that name already');
}

export interface SaveUploadOptions {
  /** The folder's real path (checked by the caller: exists, writable, not private). */
  dir: string;
  /** Cleaned name (uploadName). */
  name: string;
  /** The request body. */
  source: Readable;
  /** Called with each chunk's size as it arrives (progress, idle timer). */
  onData?: (bytes: number) => void;
  /** Final names never used (the bridge's private files). */
  skip?: (full: string) => boolean;
}

/**
 * Streams `source` to a hidden temp file in `dir` (created with O_EXCL, mode 0644 less the umask, never
 * executable), then gives it its final name (placeUpload). Memory stays at a few stream buffers whatever the
 * size: the write stream's backpressure pauses the request. The temp file is removed if anything fails or the
 * client goes away.
 */
export async function saveUpload(o: SaveUploadOptions): Promise<{ name: string; path: string; bytes: number }> {
  const tmp = path.join(o.dir, tempName(o.name));
  const handle = await fs.promises.open(
    tmp,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o644,
  );
  let bytes = 0;
  try {
    // The write stream owns the handle and closes it when done (or destroyed).
    await pipeline(
      o.source,
      async function* (src: AsyncIterable<Buffer>) {
        for await (const chunk of src) {
          bytes += chunk.length;
          o.onData?.(chunk.length);
          yield chunk;
        }
      },
      handle.createWriteStream(),
    );
    const name = await placeUpload(tmp, o.dir, o.name, o.skip ?? (() => false));
    return { name, path: path.join(o.dir, name), bytes };
  } catch (e) {
    await handle.close().catch(() => {});
    await fs.promises.unlink(tmp).catch(() => {});
    throw e;
  }
}
