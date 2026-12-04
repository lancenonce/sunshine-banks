/** Spec §11.4: the same lux → solar mapping the CoreS3 firmware uses. Pure, so tests can cover it. */

export const PANEL_DERATE = 0.85;

/** Appliances you can toggle on the CoreS3 touch screen (spec §11.4). */
export const SIM_APPLIANCES = {
  fridge: 150,
  fans: 140, // 2 × 70 W
  tv: 90,
  ac: 900,
} as const;
export type SimAppliance = keyof typeof SIM_APPLIANCES;

/** G_sim (W/m²) = min(1000, lux / LUX_FULL × 1000). */
export function irradianceFromLux(lux: number, luxFull: number): number {
  if (luxFull <= 0) return 0;
  return Math.min(1000, Math.max(0, (lux / luxFull) * 1000));
}

/** P_pv (W) = kWp × 1000 × (G / 1000) × 0.85. */
export function pvWatts(kwp: number, irradiance: number): number {
  return kwp * 1000 * (irradiance / 1000) * PANEL_DERATE;
}

export function loadWatts(on: Iterable<SimAppliance>): number {
  let w = 0;
  for (const a of on) w += SIM_APPLIANCES[a];
  return w;
}

/** Grid = load − PV (positive import, negative export) when there is no battery. */
export function gridWatts(load: number, pv: number): number {
  return load - pv;
}

export interface BatteryStep {
  socWh: number;
  /** Battery power, W: positive charging, negative discharging. */
  bW: number;
  /** Grid power after the battery, W: positive import, negative export. */
  gW: number;
}

/**
 * One time step of a simple home battery: solar surplus charges it, a deficit draws it
 * down to the reserve (1 − depth of discharge), and only what's left touches the grid.
 * Power is limited to 0.5 C, a typical hybrid-inverter rate.
 */
export function stepBattery(
  battery: { capWh: number; socWh: number },
  pvW: number,
  loadW: number,
  dtSec: number,
  depthOfDischarge = 0.9,
): BatteryStep {
  const { capWh } = battery;
  if (capWh <= 0 || dtSec <= 0) return { socWh: battery.socWh, bW: 0, gW: loadW - pvW };
  const maxW = capWh * 0.5;
  const surplus = pvW - loadW;
  let bW: number;
  if (surplus >= 0) {
    const roomW = ((capWh - battery.socWh) * 3600) / dtSec;
    bW = roomW < 1e-6 ? 0 : Math.min(surplus, maxW, roomW);
  } else {
    const reserveWh = Math.round(capWh * (1 - depthOfDischarge) * 1e6) / 1e6;
    const availW = Math.max(0, ((battery.socWh - reserveWh) * 3600) / dtSec);
    bW = availW < 1e-6 ? 0 : -Math.min(-surplus, maxW, availW);
  }
  const socWh = Math.min(capWh, Math.max(0, battery.socWh + (bW * dtSec) / 3600));
  return { socWh, bW, gW: loadW - pvW + bW };
}

export interface SimLoad {
  /** Toggle key on the keyboard. */
  key: string;
  label: string;
  watts: number;
}

/** The customer's quoted appliances as toggleable loads (keys 1–9, then a–z minus reserved). */
export function loadsFromQuote(items: Array<{ name: string; watts: number; count?: number }>): SimLoad[] {
  const keys = "123456789bghjkmoprtuvwxyz".split("");
  return items.slice(0, keys.length).map((l, i) => {
    const count = l.count ?? 1;
    return { key: keys[i]!, label: count > 1 ? `${count}× ${l.name}` : l.name, watts: l.watts * count };
  });
}
