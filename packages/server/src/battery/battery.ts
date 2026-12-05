import fs from 'node:fs/promises';
import path from 'node:path';
import type { Battery } from '@herdr-mobile/protocol';
import { type Logger, silentLogger } from '../log.js';

export const DEFAULT_POWER_SUPPLY = '/sys/class/power_supply';

async function text(file: string): Promise<string | null> {
  try {
    return (await fs.readFile(file, 'utf8')).trim();
  } catch {
    return null;
  }
}

/**
 * The battery from a power_supply dir (sysfs layout): the first `BAT*` with a capacity. Charging = status
 * "Charging", or "Full" with a mains supply online. Null when there is no battery.
 */
export async function readBattery(root = DEFAULT_POWER_SUPPLY): Promise<Battery | null> {
  let names: string[];
  try {
    names = (await fs.readdir(root)).sort();
  } catch {
    return null;
  }
  let acOnline = false;
  for (const n of names) {
    if ((await text(path.join(root, n, 'type'))) === 'Mains' || /^(AC|ADP)/i.test(n)) {
      if ((await text(path.join(root, n, 'online'))) === '1') acOnline = true;
    }
  }
  for (const n of names.filter((n) => /^BAT/i.test(n))) {
    if ((await text(path.join(root, n, 'present'))) === '0') continue;
    const cap = Number.parseInt((await text(path.join(root, n, 'capacity'))) ?? '', 10);
    if (!Number.isFinite(cap)) continue;
    const status = await text(path.join(root, n, 'status'));
    return { percent: Math.max(0, Math.min(100, cap)), charging: status === 'Charging' || (status === 'Full' && acOnline) };
  }
  return null;
}

/** Re-reads the battery on start and every `pollMs` (30 s); `onChange` when it changed. */
export class BatteryMonitor {
  private current: Battery | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly log: Logger;

  constructor(private readonly opts: { root?: string; pollMs?: number; onChange: () => void; logger?: Logger }) {
    this.log = opts.logger ?? silentLogger;
  }

  get state(): Battery | null {
    return this.current;
  }

  start(): void {
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), this.opts.pollMs ?? 30_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async refresh(): Promise<void> {
    let next: Battery | null = null;
    try {
      next = await readBattery(this.opts.root);
    } catch (e) {
      this.log.warn({ err: (e as Error).message }, 'battery: read failed');
    }
    if (next?.percent === this.current?.percent && next?.charging === this.current?.charging) return;
    this.current = next;
    this.opts.onChange();
  }
}
