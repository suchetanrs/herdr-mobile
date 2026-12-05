// @vitest-environment jsdom
import type { World } from '@herdr-mobile/protocol';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { sampleWorld } from '../test/fixtures';
import { renderWith } from '../test/render';
import { BatteryPill } from './Battery';

afterEach(cleanup);

const withBattery = (battery: World['battery']): World => ({ ...sampleWorld(), battery });

describe('Battery pill', () => {
  it('is hidden when the bridge sends no battery', () => {
    renderWith(<BatteryPill />, withBattery(null));
    expect(screen.queryByRole('img', { name: /Laptop battery/ })).toBeNull();
    cleanup();
    renderWith(<BatteryPill />, sampleWorld());
    expect(screen.queryByRole('img', { name: /Laptop battery/ })).toBeNull();
  });

  it('shows the percent, a bolt while charging, and follows patches', () => {
    const { services, container } = renderWith(<BatteryPill />, withBattery({ percent: 93, charging: false }));
    const pill = screen.getByRole('img', { name: 'Laptop battery 93%' });
    expect(pill.textContent).toBe('93%');
    expect(container.querySelector('.battery-bolt')).toBeNull();
    act(() => {
      services.store.handle({
        t: 'patch',
        seq: services.store.getState().seq + 1,
        ops: [{ op: 'battery', value: { percent: 94, charging: true } }],
      });
    });
    expect(screen.getByRole('img', { name: 'Laptop battery 94%, charging' }).textContent).toBe('94%');
    expect(container.querySelector('.battery-bolt')).not.toBeNull();
    act(() => {
      services.store.handle({ t: 'patch', seq: services.store.getState().seq + 1, ops: [{ op: 'battery', value: null }] });
    });
    expect(screen.queryByRole('img', { name: /Laptop battery/ })).toBeNull();
  });
});
