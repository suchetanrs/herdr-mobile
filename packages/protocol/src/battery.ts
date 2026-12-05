/*
 * The laptop's battery, in the world as `battery` (read from /sys/class/power_supply every 30 s).
 * Optional and additive: absent or null when the machine has no battery (or an older bridge); clients then show nothing.
 */
export interface Battery {
  /** Charge, 0-100. */
  percent: number;
  /** Charging now, or full with the charger connected. */
  charging: boolean;
}
