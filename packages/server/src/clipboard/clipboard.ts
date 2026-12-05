import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { CLIPBOARD_MAX_BYTES, type ClipboardResult } from '@herdr-mobile/protocol';

/** A program's stdout, cut at `maxBytes` (the program is then killed). */
export interface RunResult {
  stdout: Buffer;
  truncated: boolean;
}

/** `timeout`: killed after timeoutMs; `missing`: not installed; `failed`: a non-zero exit (stderr kept). */
export class RunError extends Error {
  constructor(
    readonly kind: 'timeout' | 'missing' | 'failed',
    readonly stderr = '',
  ) {
    super(`${kind}${stderr ? `: ${stderr.trim().slice(0, 200)}` : ''}`);
  }
}

export type ClipboardRun = (
  file: string,
  args: readonly string[],
  opts: { env: NodeJS.ProcessEnv; timeoutMs: number; maxBytes: number },
) => Promise<RunResult>;

/** The bridge couldn't read the clipboard (HTTP 503); the message is for the phone. */
export class ClipboardError extends Error {}

export const NO_TEXT = 'The clipboard holds no text';

export interface ClipboardReader {
  read(): Promise<ClipboardResult>;
}

export const spawnRun: ClipboardRun = (file, args, { env, timeoutMs, maxBytes }) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new RunError('timeout')));
    }, timeoutMs);
    child.stdout.on('data', (c: Buffer) => {
      if (done) return;
      if (size + c.length > maxBytes) {
        chunks.push(c.subarray(0, maxBytes - size));
        child.kill('SIGKILL');
        finish(() => resolve({ stdout: Buffer.concat(chunks), truncated: true }));
        return;
      }
      chunks.push(c);
      size += c.length;
    });
    child.stderr.on('data', (c: Buffer) => {
      if (stderr.length < 2000) stderr += c.toString();
    });
    child.on('error', (e: NodeJS.ErrnoException) =>
      finish(() => reject(new RunError(e.code === 'ENOENT' ? 'missing' : 'failed', e.message))),
    );
    child.on('close', (code) =>
      finish(() => (code === 0 ? resolve({ stdout: Buffer.concat(chunks), truncated: false }) : reject(new RunError('failed', stderr)))),
    );
  });

/** Clipboard bytes as a result: empty, or UTF-8 text (a cut multi-byte character at the end is dropped). */
export function textResult(buf: Buffer, truncated: boolean): ClipboardResult {
  if (buf.length === 0) return { empty: true };
  // stream: true keeps an incomplete last character back instead of turning it into U+FFFD.
  const text = new TextDecoder().decode(buf, { stream: truncated });
  return { text, bytes: Buffer.byteLength(text), ...(truncated ? { truncated: true as const } : {}) };
}

const TEXT_TARGETS = new Set(['UTF8_STRING', 'STRING', 'TEXT', 'COMPOUND_TEXT', 'text/plain', 'text/plain;charset=utf-8']);
export const hasText = (targets: readonly string[]) => targets.some((t) => TEXT_TARGETS.has(t) || t.startsWith('text/plain'));

/** `systemctl --user show-environment` -> {KEY: value} (systemd quotes odd values as $'...'; plain ones are bare). */
export function parseEnvironment(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    let v = line.slice(eq + 1);
    if (v.startsWith("$'") && v.endsWith("'")) v = v.slice(2, -1).replace(/\\(.)/g, '$1');
    out[line.slice(0, eq)] = v;
  }
  return out;
}

/**
 * The X clipboard through `xclip -selection clipboard`, on demand. DISPLAY and XAUTHORITY come from the bridge's
 * environment, or else from the user's systemd environment at request time (a user service started before the
 * desktop session has neither). Text only, cut at maxBytes, everything within timeoutMs. Never logs the content.
 */
export class XclipReader implements ClipboardReader {
  private readonly run: ClipboardRun;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;

  constructor(opts: { run?: ClipboardRun; env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBytes?: number } = {}) {
    this.run = opts.run ?? spawnRun;
    this.env = opts.env ?? process.env;
    this.timeoutMs = opts.timeoutMs ?? 3000;
    this.maxBytes = opts.maxBytes ?? CLIPBOARD_MAX_BYTES;
  }

  async read(): Promise<ClipboardResult> {
    const deadline = Date.now() + this.timeoutMs;
    const left = () => Math.max(1, deadline - Date.now());
    const env = { ...this.env, ...(await this.display(left)) };
    const xclip = (args: string[], maxBytes: number) =>
      this.run('xclip', ['-selection', 'clipboard', ...args, '-o'], { env, timeoutMs: left(), maxBytes });

    let targets: string[] | null = null;
    try {
      const out = await xclip(['-t', 'TARGETS'], 64 * 1024);
      targets = out.stdout
        .toString('utf8')
        .split('\n')
        .map((x) => x.trim())
        .filter(Boolean);
    } catch (e) {
      // No owner (empty clipboard) or an owner without TARGETS: reading the text below tells.
      failure(e, false);
    }
    if (targets && targets.length > 0 && !hasText(targets)) return { error: NO_TEXT };

    let out: RunResult;
    try {
      out = await xclip([], this.maxBytes);
    } catch (e) {
      failure(e, false);
      try {
        out = await xclip(['-t', 'UTF8_STRING'], this.maxBytes);
      } catch (e2) {
        failure(e2, true);
        return { empty: true };
      }
    }
    return textResult(out.stdout, out.truncated);
  }

  /** DISPLAY/XAUTHORITY: the bridge's own, else the user's systemd environment's. */
  private async display(left: () => number): Promise<Record<string, string>> {
    const got: Record<string, string> = {};
    if (this.env.DISPLAY) got.DISPLAY = this.env.DISPLAY;
    if (this.env.XAUTHORITY) got.XAUTHORITY = this.env.XAUTHORITY;
    if (!got.DISPLAY || !got.XAUTHORITY) {
      try {
        const out = await this.run('systemctl', ['--user', 'show-environment'], {
          env: { ...this.env, SYSTEMD_PAGER: '', SYSTEMD_COLORS: '0' },
          timeoutMs: left(),
          maxBytes: 256 * 1024,
        });
        const sys = parseEnvironment(out.stdout.toString('utf8'));
        if (!got.DISPLAY && sys.DISPLAY) got.DISPLAY = sys.DISPLAY;
        if (!got.XAUTHORITY && sys.XAUTHORITY) got.XAUTHORITY = sys.XAUTHORITY;
      } catch (e) {
        if (e instanceof RunError && e.kind === 'timeout') throw new ClipboardError('The clipboard took too long to answer');
      }
    }
    if (!got.DISPLAY) throw new ClipboardError('Can’t find the laptop’s display (no DISPLAY)');
    return got;
  }
}

/**
 * A failed xclip run: throws for what won't get better by trying another way (timeout, not installed, no display);
 * `last`: also for any other failure except "nothing there".
 */
function failure(e: unknown, last: boolean): void {
  if (!(e instanceof RunError)) throw e;
  if (e.kind === 'timeout') throw new ClipboardError('The clipboard took too long to answer');
  if (e.kind === 'missing') throw new ClipboardError('xclip isn’t installed on the laptop');
  if (/open display/i.test(e.stderr)) throw new ClipboardError('Can’t open the laptop’s display');
  if (last && !/not available/i.test(e.stderr)) throw new ClipboardError('Couldn’t read the clipboard');
}

/** Test hook (HERDR_MOBILE_CLIPBOARD=file:<path>): the file's text is the clipboard; no file = empty. */
export class FileClipboard implements ClipboardReader {
  constructor(
    private readonly file: string,
    private readonly maxBytes = CLIPBOARD_MAX_BYTES,
  ) {}

  async read(): Promise<ClipboardResult> {
    let buf: Buffer;
    try {
      buf = await fs.readFile(this.file);
    } catch {
      return { empty: true };
    }
    return textResult(buf.subarray(0, this.maxBytes), buf.length > this.maxBytes);
  }
}
