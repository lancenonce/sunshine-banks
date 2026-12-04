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

/** Grid = load − PV (positive import, negative export; no battery in the demo). */
export function gridWatts(load: number, pv: number): number {
  return load - pv;
}
