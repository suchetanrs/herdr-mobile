import { type ChildProcess, execFile, spawn } from 'node:child_process';
import type { ScreenAction } from '@herdr-mobile/protocol';
import { type ScreenAdapter, ScreenRefused, type ScreenSession } from './adapter.js';

/** Runs a program, resolving its stdout (rejects on a non-zero exit or a timeout). */
export type Runner = (file: string, args: readonly string[]) => Promise<string>;

const ENV = { ...process.env, LC_ALL: 'C', SYSTEMD_PAGER: '', SYSTEMD_COLORS: '0' };

export const execRunner: Runner = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { env: ENV, timeout: 5000, maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
      if (err)
        reject(
          new Error(
            `${file} ${args[0] ?? ''} failed: ${String(stderr || err.message)
              .trim()
              .slice(0, 300)}`,
          ),
        );
      else resolve(stdout);
    });
  });

/** logind session ids are short and plain ("3", "c2"); anything else (an option like `--all`) never reaches loginctl. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const GRAPHICAL = new Set(['wayland', 'x11', 'mir']);
const PROPS = ['Id', 'User', 'Type', 'Class', 'Remote', 'Seat', 'Active', 'State', 'LockedHint'];

/** `loginctl list-sessions --no-legend` -> [{id, uid}] (columns: SESSION UID USER SEAT TTY ...). */
export function parseSessionList(text: string): Array<{ id: string; uid: number }> {
  const out: Array<{ id: string; uid: number }> = [];
  for (const line of text.split('\n')) {
    const [id, uid] = line.trim().split(/\s+/);
    if (id && uid && SESSION_ID.test(id) && /^\d+$/.test(uid)) out.push({ id, uid: Number(uid) });
  }
  return out;
}

/** `loginctl show-session <id> -p A -p B` -> {A: ..., B: ...}. */
export function parseProps(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/**
 * Which kind of graphical session of this user `p` is: `local` (wayland/x11 on a seat) or `remote` (a seatless remote
 * login such as GNOME Remote Login over RDP, while it is active or online); null for anything else.
 */
export function sessionKind(p: Record<string, string>, uid: number): 'local' | 'remote' | null {
  if (p.User !== String(uid) || !GRAPHICAL.has(p.Type ?? '') || p.Class !== 'user') return null;
  if (p.Remote !== 'yes') return p.Seat && p.State !== 'closing' ? 'local' : null;
  return p.State === 'active' || p.State === 'online' ? 'remote' : null;
}

/** A graphical session (local or remote) of this user: the only kind the bridge reads or acts on. */
export function isOwnGraphical(p: Record<string, string>, uid: number): boolean {
  return sessionKind(p, uid) !== null;
}

/**
 * The user's graphical session among `sessions` (show-session properties): a local one on a seat if there is one,
 * else a remote one; within a kind the active one first.
 */
export function pickSession(sessions: Array<Record<string, string>>, uid: number): ScreenSession | null {
  const valid = sessions.filter((p) => SESSION_ID.test(p.Id ?? ''));
  for (const kind of ['local', 'remote'] as const) {
    const own = valid.filter((p) => sessionKind(p, uid) === kind);
    const best = own.find((p) => p.Active === 'yes') ?? own.find((p) => p.State === 'active') ?? own[0];
    if (best) return { id: best.Id as string, locked: best.LockedHint === 'yes', remote: kind === 'remote' };
  }
  return null;
}

/**
 * The real screen: logind via `loginctl` (no sudo; logind lets a user lock and unlock their own sessions) and
 * `gdbus monitor` on the system bus for changes. Never acts on another user's or a non-graphical session.
 */
export class LogindScreenAdapter implements ScreenAdapter {
  private readonly uid: number;
  private readonly run: Runner;

  constructor(opts: { uid?: number; run?: Runner } = {}) {
    this.uid = opts.uid ?? process.getuid?.() ?? -1;
    this.run = opts.run ?? execRunner;
  }

  async read(): Promise<ScreenSession | null> {
    const list = parseSessionList(await this.run('loginctl', ['list-sessions', '--no-legend', '--no-pager']));
    const mine = list.filter((s) => s.uid === this.uid);
    const props = await Promise.all(mine.map((s) => this.props(s.id)));
    return pickSession(props, this.uid);
  }

  async act(action: ScreenAction, sessionId: string): Promise<void> {
    if (!SESSION_ID.test(sessionId)) throw new ScreenRefused('bad session id');
    if (!isOwnGraphical(await this.props(sessionId), this.uid)) throw new ScreenRefused(`not the user's graphical session: ${sessionId}`);
    await this.run('loginctl', ['--no-ask-password', `${action}-session`, sessionId]);
  }

  watch(poke: () => void, ended: () => void): () => void {
    let child: ChildProcess | null = null;
    try {
      child = spawn('gdbus', ['monitor', '--system', '--dest', 'org.freedesktop.login1'], {
        env: ENV,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      ended();
      return () => {};
    }
    let stopped = false;
    child.stdout?.on('data', () => poke());
    child.on('error', () => {});
    child.on('exit', () => {
      if (!stopped) ended();
    });
    return () => {
      stopped = true;
      child?.kill();
    };
  }

  private async props(id: string): Promise<Record<string, string>> {
    return parseProps(await this.run('loginctl', ['show-session', id, '--no-pager', ...PROPS.flatMap((p) => ['-p', p])]));
  }
}
