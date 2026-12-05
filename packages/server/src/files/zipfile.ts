import type fs from 'node:fs';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

/*
 * A minimal streaming ZIP writer (PKWARE APPNOTE 6.3): stored or deflated entries, UTF-8 names, nothing on disk.
 * No size or count limit: Zip64 (4.5.3, 4.3.14/15) only where a value doesn't fit, so small archives stay plain.
 * A streamed file that may pass 4 GiB gets a Zip64 extra field in its local header (sizes 0xFFFFFFFF) and a
 * 24-byte data descriptor; offsets past 4 GiB go in the central header's Zip64 field; more than 65 534 entries or
 * a central directory past 4 GiB adds the Zip64 end record and locator.
 */

const U32 = 0xffff_ffff;
const U16 = 0xffff;
/** A streamed file at least this big (when opened) is written as Zip64: deflate can grow data a little. */
const ZIP64_STREAM = 0xf000_0000;
/** Files up to this size are read whole and deflated in one go; bigger ones are streamed. */
const SMALL = 256 * 1024;
const deflateRaw = promisify(zlib.deflateRaw);

/** Already compressed: stored as they are (deflating them again costs CPU and saves nothing). */
const STORED = new Set(
  'zip gz tgz bz2 xz zst 7z rar jar apk ipa docx xlsx pptx odt jpg jpeg png gif webp heic heif avif mp4 m4v mov mkv webm avi mp3 m4a aac ogg opus flac woff woff2'.split(
    ' ',
  ),
);
const storedByName = (name: string) => STORED.has(name.slice(name.lastIndexOf('.') + 1).toLowerCase());

/** One file to put in the zip. `open` gives its bytes (or throws: the file is left out and reported). */
export interface ZipSource {
  /** Path inside the zip ('/'-separated, no leading slash). */
  name: string;
  mtime: Date;
  /** Unix permission bits. */
  mode: number;
  /** Expected size (a hint; what is read is what counts). */
  size: number;
  open(): Promise<ZipReader>;
}

export interface ZipReader {
  /** Its size when opened: never more than this is read. */
  size?: number;
  /** The file's bytes, up to its size when opened. */
  stream(): AsyncIterable<Buffer>;
  readAll(): Promise<Buffer>;
  close(): Promise<void>;
}

/** What happened to a file that is not (wholly) in the zip. */
export interface ZipProblem {
  name: string;
  reason: string;
}

function dosTime(d: Date): { time: number; date: number } {
  const y = d.getFullYear();
  if (y < 1980) return { time: 0, date: (0 << 9) | (1 << 5) | 1 };
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((Math.min(y, 2107) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

interface Written {
  name: Buffer;
  flags: number;
  method: number;
  time: number;
  date: number;
  crc: number;
  csize: number;
  usize: number;
  mode: number;
  offset: number;
  /** Written with a Zip64 local header and descriptor (the central header then carries both sizes as Zip64). */
  zip64: boolean;
}

/** A Zip64 extended information extra field (header 0x0001) holding `values` as 8-byte numbers. */
function zip64Extra(values: number[]): Buffer {
  const b = Buffer.alloc(4 + 8 * values.length);
  b.writeUInt16LE(0x0001, 0);
  b.writeUInt16LE(8 * values.length, 2);
  for (const [i, v] of values.entries()) b.writeBigUInt64LE(BigInt(v), 4 + 8 * i);
  return b;
}

function localHeader(e: Omit<Written, 'offset' | 'mode'>): Buffer {
  // Zip64: sizes unknown yet (data descriptor), both 0 in the extra field, as APPNOTE 4.5.3 asks for a local header.
  const extra = e.zip64 ? zip64Extra([0, 0]) : Buffer.alloc(0);
  const b = Buffer.alloc(30);
  b.writeUInt32LE(0x04034b50, 0);
  b.writeUInt16LE(e.zip64 ? 45 : 20, 4);
  b.writeUInt16LE(e.flags, 6);
  b.writeUInt16LE(e.method, 8);
  b.writeUInt16LE(e.time, 10);
  b.writeUInt16LE(e.date, 12);
  b.writeUInt32LE(e.crc, 14);
  b.writeUInt32LE(e.zip64 ? U32 : e.csize, 18);
  b.writeUInt32LE(e.zip64 ? U32 : e.usize, 22);
  b.writeUInt16LE(e.name.length, 26);
  b.writeUInt16LE(extra.length, 28);
  return Buffer.concat([b, e.name, extra]);
}

function descriptor(zip64: boolean, crc: number, csize: number, usize: number): Buffer {
  const b = Buffer.alloc(zip64 ? 24 : 16);
  b.writeUInt32LE(0x08074b50, 0);
  b.writeUInt32LE(crc, 4);
  if (zip64) {
    b.writeBigUInt64LE(BigInt(csize), 8);
    b.writeBigUInt64LE(BigInt(usize), 16);
  } else {
    b.writeUInt32LE(csize, 8);
    b.writeUInt32LE(usize, 12);
  }
  return b;
}

function centralHeader(e: Written): Buffer {
  // Zip64 fields, in the order APPNOTE 4.5.3 fixes, for each value that doesn't fit (or both sizes after a Zip64 local header).
  const big = { usize: e.zip64 || e.usize >= U32, csize: e.zip64 || e.csize >= U32, offset: e.offset >= U32 };
  const values = [...(big.usize ? [e.usize] : []), ...(big.csize ? [e.csize] : []), ...(big.offset ? [e.offset] : [])];
  const extra = values.length > 0 ? zip64Extra(values) : Buffer.alloc(0);
  const version = values.length > 0 ? 45 : 20;
  const b = Buffer.alloc(46);
  b.writeUInt32LE(0x02014b50, 0);
  b.writeUInt16LE((3 << 8) | version, 4); // made by Unix, so the external attributes carry the mode
  b.writeUInt16LE(version, 6);
  b.writeUInt16LE(e.flags, 8);
  b.writeUInt16LE(e.method, 10);
  b.writeUInt16LE(e.time, 12);
  b.writeUInt16LE(e.date, 14);
  b.writeUInt32LE(e.crc, 16);
  b.writeUInt32LE(big.csize ? U32 : e.csize, 20);
  b.writeUInt32LE(big.usize ? U32 : e.usize, 24);
  b.writeUInt16LE(e.name.length, 28);
  b.writeUInt16LE(extra.length, 30);
  // comment, disk, internal attributes: 0
  b.writeUInt32LE(((0o100000 | (e.mode & 0o777)) << 16) >>> 0, 38);
  b.writeUInt32LE(big.offset ? U32 : e.offset, 42);
  return Buffer.concat([b, e.name, extra]);
}

/** The end of central directory record, preceded by the Zip64 end record and locator when a value doesn't fit. */
function endRecords(count: number, size: number, offset: number): Buffer {
  const zip64 = count >= U16 || size >= U32 || offset >= U32;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Math.min(count, U16), 8);
  end.writeUInt16LE(Math.min(count, U16), 10);
  end.writeUInt32LE(Math.min(size, U32), 12);
  end.writeUInt32LE(Math.min(offset, U32), 16);
  if (!zip64) return end;
  const rec = Buffer.alloc(56);
  rec.writeUInt32LE(0x06064b50, 0);
  rec.writeBigUInt64LE(44n, 4); // size of the rest of the record
  rec.writeUInt16LE((3 << 8) | 45, 12);
  rec.writeUInt16LE(45, 14);
  // this disk, disk with the central directory: 0
  rec.writeBigUInt64LE(BigInt(count), 24);
  rec.writeBigUInt64LE(BigInt(count), 32);
  rec.writeBigUInt64LE(BigInt(size), 40);
  rec.writeBigUInt64LE(BigInt(offset), 48);
  const loc = Buffer.alloc(20);
  loc.writeUInt32LE(0x07064b50, 0);
  loc.writeBigUInt64LE(BigInt(offset + size), 8); // where the Zip64 end record starts
  loc.writeUInt32LE(1, 16); // disks in all
  return Buffer.concat([rec, loc, end]);
}

/**
 * The zip of `sources`, as chunks. A file that can't be opened is left out, one that fails part way is cut
 * there (its entry stays valid); both go to `problems`, and `trailer(problems)` (when it returns a file) is
 * added last, e.g. a list of what was left out. Stop by ending the iteration (the open file is closed).
 */
export async function* zipStream(
  sources: Iterable<ZipSource>,
  opts: { problems?: ZipProblem[]; trailer?: (problems: ZipProblem[]) => { name: string; data: Buffer } | null } = {},
): AsyncGenerator<Buffer> {
  const problems = opts.problems ?? [];
  const central: Written[] = [];
  let offset = 0;

  const addBuffer = function* (name: Buffer, src: { mtime: Date; mode: number }, data: Buffer, compressed: Buffer | null) {
    const { time, date } = dosTime(src.mtime);
    const crc = zlib.crc32(data) >>> 0;
    const deflated = compressed !== null && compressed.length < data.length;
    const body = deflated ? compressed : data;
    const e: Written = {
      name,
      flags: 0x0800,
      method: deflated ? 8 : 0,
      time,
      date,
      crc,
      csize: body.length,
      usize: data.length,
      mode: src.mode,
      offset,
      zip64: false,
    };
    const head = localHeader(e);
    yield head;
    yield body;
    offset += head.length + body.length;
    central.push(e);
  };

  for (const src of sources) {
    const name = Buffer.from(src.name, 'utf8');
    if (name.length > 0xffff) {
      problems.push({ name: src.name, reason: 'name too long for a zip' });
      continue;
    }
    let reader: ZipReader;
    try {
      reader = await src.open();
    } catch (e) {
      problems.push({ name: src.name, reason: reasonOf(e) });
      continue;
    }
    try {
      const size = reader.size ?? src.size;
      if (size <= SMALL) {
        let data: Buffer;
        try {
          data = await reader.readAll();
        } catch (e) {
          problems.push({ name: src.name, reason: reasonOf(e) });
          continue;
        }
        yield* addBuffer(name, src, data, storedByName(src.name) || data.length < 64 ? null : await deflateRaw(data));
        continue;
      }
      // Big: streamed, sizes and CRC in a data descriptor after the data.
      const deflate = !storedByName(src.name);
      const { time, date } = dosTime(src.mtime);
      const e: Written = {
        name,
        flags: 0x0808,
        method: deflate ? 8 : 0,
        time,
        date,
        crc: 0,
        csize: 0,
        usize: 0,
        mode: src.mode,
        offset,
        zip64: size >= ZIP64_STREAM,
      };
      const head = localHeader(e);
      yield head;
      offset += head.length;
      let crc = 0;
      let usize = 0;
      let csize = 0;
      let failed: unknown = null;
      // A plain entry's sizes must fit in 32 bits (only a reader without a size could go past it).
      const cap = e.zip64 ? Number.POSITIVE_INFINITY : ZIP64_STREAM;
      if (deflate) {
        const z = zlib.createDeflateRaw({ level: 6 });
        z.on('error', () => {});
        const feeding = (async () => {
          try {
            for await (const chunk of reader.stream()) {
              if (z.destroyed) break;
              if (usize + chunk.length > cap) throw new ZipSkip('grew while zipping');
              crc = zlib.crc32(chunk, crc);
              usize += chunk.length;
              // 'close' too: when the download stops, the deflater is destroyed and never drains.
              if (!z.write(chunk))
                await new Promise<void>((r) => {
                  const done = () => {
                    z.off('drain', done).off('close', done);
                    r();
                  };
                  z.on('drain', done).on('close', done);
                });
            }
          } catch (err) {
            failed = err;
          } finally {
            z.end();
          }
        })();
        try {
          for await (const out of z as AsyncIterable<Buffer>) {
            csize += out.length;
            yield out;
          }
        } finally {
          z.destroy();
          await feeding;
        }
      } else {
        try {
          for await (const chunk of reader.stream()) {
            if (usize + chunk.length > cap) throw new ZipSkip('grew while zipping');
            crc = zlib.crc32(chunk, crc);
            usize += chunk.length;
            csize += chunk.length;
            yield chunk;
          }
        } catch (err) {
          failed = err;
        }
      }
      if (failed) problems.push({ name: src.name, reason: `${reasonOf(failed)} after ${usize} bytes (cut short)` });
      e.crc = crc >>> 0;
      e.csize = csize;
      e.usize = usize;
      const d = descriptor(e.zip64, e.crc, csize, usize);
      yield d;
      offset += csize + d.length;
      central.push(e);
    } finally {
      await reader.close().catch(() => {});
    }
  }

  const extra = opts.trailer?.(problems);
  if (extra) yield* addBuffer(Buffer.from(extra.name, 'utf8'), { mtime: new Date(), mode: 0o644 }, extra.data, null);

  const start = offset;
  for (const e of central) {
    const c = centralHeader(e);
    offset += c.length;
    yield c;
  }
  yield endRecords(central.length, offset - start, start);
}

function reasonOf(e: unknown): string {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === 'EACCES' || code === 'EPERM') return 'permission denied';
  if (code === 'ENOENT') return 'gone (deleted while zipping)';
  if (e instanceof ZipSkip) return e.message;
  return code ? `read error (${code})` : `read error (${(e as Error)?.message ?? 'unknown'})`;
}

/** A source refusing itself on open (e.g. no longer a regular file), with the reason to report. */
export class ZipSkip extends Error {}

/** A reader over an open file handle, up to `size` bytes. */
export function handleReader(handle: fs.promises.FileHandle, size: number): ZipReader {
  return {
    size,
    stream: () => handle.createReadStream({ start: 0, end: Math.max(0, size - 1), autoClose: false, highWaterMark: 256 * 1024 }),
    readAll: async () => {
      if (size === 0) return Buffer.alloc(0);
      const buf = Buffer.alloc(size);
      let at = 0;
      while (at < size) {
        const { bytesRead } = await handle.read(buf, at, size - at, at);
        if (bytesRead === 0) break;
        at += bytesRead;
      }
      return buf.subarray(0, at);
    },
    close: () => handle.close(),
  };
}
