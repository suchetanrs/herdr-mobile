import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BatteryMonitor, readBattery } from '../src/battery/battery.js';
import { rmDir, tmpDir } from './helpers/tmp.js';

let dir = '';
afterEach(() => {
  if (dir) rmDir(dir);
  dir = '';
});

/** A fake /sys/class/power_supply: supply name -> its files. */
function sysfs(supplies: Record<string, Record<string, string>>): string {
  dir = tmpDir('battery');
  for (const [name, files] of Object.entries(supplies)) {
    fs.mkdirSync(path.join(dir, name));
    for (const [f, v] of Object.entries(files)) fs.writeFileSync(path.join(dir, name, f), `${v}\n`);
  }
  return dir;
}
const laptop = (status: string, online: string, capacity = '93') =>
  sysfs({
    ACAD: { type: 'Mains', online },
    BAT1: { type: 'Battery', present: '1', capacity, status },
    'ucsi-source-psy-USBC000:001': { type: 'USB', online: '0' },
  });

describe('battery reader', () => {
  it('reads percent and charging from BAT* + the mains supply', async () => {
    expect(await readBattery(laptop('Discharging', '0'))).toEqual({ percent: 93, charging: false });
    expect(await readBattery(laptop('Charging', '1', '41'))).toEqual({ percent: 41, charging: true });
    expect(await readBattery(laptop('Full', '1', '100'))).toEqual({ percent: 100, charging: true });
    expect(await readBattery(laptop('Full', '0', '100'))).toEqual({ percent: 100, charging: false });
    expect(await readBattery(laptop('Not charging', '1', '80'))).toEqual({ percent: 80, charging: false });
  });

  it('is null without a battery (desktop, missing dir, absent battery, no capacity)', async () => {
    expect(await readBattery(sysfs({ AC: { type: 'Mains', online: '1' } }))).toBeNull();
    rmDir(dir);
    expect(await readBattery(path.join(dir, 'missing'))).toBeNull();
    expect(await readBattery(sysfs({ BAT0: { present: '0', capacity: '50', status: 'Unknown' } }))).toBeNull();
    rmDir(dir);
    expect(await readBattery(sysfs({ BAT0: { status: 'Unknown' } }))).toBeNull();
  });

  it('the monitor reads at start and reports changes only', async () => {
    const root = laptop('Discharging', '0', '50');
    let changes = 0;
    const m = new BatteryMonitor({ root, pollMs: 60_000, onChange: () => changes++ });
    await m.refresh();
    expect(m.state).toEqual({ percent: 50, charging: false });
    await m.refresh();
    expect(changes).toBe(1);
    fs.writeFileSync(path.join(root, 'BAT1/status'), 'Charging\n');
    await m.refresh();
    expect(m.state).toEqual({ percent: 50, charging: true });
    expect(changes).toBe(2);
    m.stop();
  });
});
