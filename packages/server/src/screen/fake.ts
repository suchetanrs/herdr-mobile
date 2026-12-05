import type { ScreenAction } from '@herdr-mobile/protocol';
import type { ScreenAdapter, ScreenSession } from './adapter.js';
import { ScreenRefused } from './adapter.js';

/** In memory, for tests and the e2e bridge (HERDR_MOBILE_SCREEN_ADAPTER=fake): never touches the real screen. */
export class FakeScreenAdapter implements ScreenAdapter {
  readonly actions: Array<{ action: ScreenAction; sessionId: string }> = [];
  private readonly pokes = new Set<() => void>();

  constructor(
    public session: ScreenSession | null = { id: 'fake', locked: false, remote: false },
    /** Test hook: act() throws this. */
    public failWith: Error | null = null,
  ) {}

  async read(): Promise<ScreenSession | null> {
    return this.session ? { ...this.session } : null;
  }

  async act(action: ScreenAction, sessionId: string): Promise<void> {
    if (!this.session || sessionId !== this.session.id) throw new ScreenRefused(`not the user's graphical session: ${sessionId}`);
    if (this.failWith) throw this.failWith;
    this.actions.push({ action, sessionId });
    this.session = { ...this.session, locked: action === 'lock' };
    this.changed();
  }

  /** Test hook: the lock changed outside the bridge. */
  set(session: ScreenSession | null): void {
    this.session = session;
    this.changed();
  }

  watch(poke: () => void): () => void {
    this.pokes.add(poke);
    return () => this.pokes.delete(poke);
  }

  private changed(): void {
    for (const p of this.pokes) p();
  }
}
