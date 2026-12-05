import { load, save } from './storage';

type Listener = () => void;

/**
 * Driving mode (the Conversation tab's big Speak / Send / Listen buttons): on or off per device (`hm.drive`),
 * and per agent the last message the person listened to or saw there (`hm.drive.heard.<id>`), which decides
 * when Listen turns green.
 */
class Driving {
  private on = load<boolean>('drive', false);
  private readonly listeners = new Set<Listener>();

  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  get = (): boolean => this.on;

  set(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    save('drive', on || null);
    for (const l of this.listeners) l();
  }

  heard(terminalId: string): string | null {
    return load<string | null>(`drive.heard.${terminalId}`, null);
  }

  setHeard(terminalId: string, key: string | null): void {
    save(`drive.heard.${terminalId}`, key);
  }
}

export const driving = new Driving();
