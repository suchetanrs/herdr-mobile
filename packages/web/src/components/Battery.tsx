import { useSelector } from '../hooks/app';
import { Icon } from './Icon';

/** The laptop's battery: "92%" with a bolt while charging. Hidden when the bridge reports no battery. */
export function BatteryPill({ className }: { className?: string }) {
  const battery = useSelector((s) => s.world.battery ?? null);
  if (!battery) return null;
  const label = `Laptop battery ${battery.percent}%${battery.charging ? ', charging' : ''}`;
  return (
    <span className={`battery-pill${className ? ` ${className}` : ''}`} role="img" aria-label={label} title={label}>
      <Icon name="battery" size={13} />
      <span className="battery-pct">{battery.percent}%</span>
      {battery.charging && <Icon name="zap" size={11} className="battery-bolt" />}
    </span>
  );
}
