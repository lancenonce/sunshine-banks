import type { GlobalConfig } from "@sunshine/shared";
import type { Climatology } from "./climatology.js";
import { mean } from "./climatology.js";
import type { LoadBreakdown } from "./spend.js";

export interface SizingResult {
  /** Mean PSH over the year. */
  meanPsh: number;
  /** kWh produced per kWp per month (spec §4.3 Y_kWp). */
  yKwhPerKwpMonth: number;
  /** Energy solar is sized to cover, kWh per month. */
  eTargetKwhMonth: number;
  /** Unrounded kWp needed. */
  kwpNeed: number;
  /** Installed kWp after step rounding and roof cap. */
  kwp: number;
  batteryKwh: number;
  roofCapped: boolean;
}

export function roundUpToStep(x: number, step: number): number {
  // Small epsilon so 2.0000000001 does not become 2.25.
  return Math.ceil(x / step - 1e-9) * step;
}

/** kWh per kWp per month: mean(PSH) × days × PR_design. */
export function yieldPerKwp(climatology: Climatology, global: GlobalConfig): number {
  return mean(climatology.monthlyPsh) * global.daysPerMonth * global.prDesign;
}

/** Battery capacity needed to shift evening load (spec §4.3). */
export function batteryKwhFor(eveningKwhDay: number, global: GlobalConfig): number {
  return (eveningKwhDay * global.battery.sizingFactor) / global.battery.depthOfDischarge;
}

/**
 * Spec §4.3: size the array. Without a battery solar covers only daytime load; with one
 * it also covers the evening share the battery shifts. kWp rounds up to the 0.25 step,
 * then is capped by the roof.
 */
export function sizeSystem(
  load: LoadBreakdown,
  climatology: Climatology,
  global: GlobalConfig,
  opts: { wantsBattery: boolean; roofMaxKwp?: number },
): SizingResult {
  const meanPsh = mean(climatology.monthlyPsh);
  const yKwhPerKwpMonth = yieldPerKwp(climatology, global);
  const days = global.daysPerMonth;
  const eTargetKwhMonth = (load.daytimeKwhDay + (opts.wantsBattery ? load.eveningKwhDay : 0)) * days;
  const kwpNeed = eTargetKwhMonth / yKwhPerKwpMonth;
  const roof = opts.roofMaxKwp ?? global.defaultRoofMaxKwp;
  const rounded = Math.max(global.kwpStep, roundUpToStep(kwpNeed, global.kwpStep));
  const kwp = Math.min(rounded, roof);
  const batteryKwh = opts.wantsBattery ? roundUpToStep(batteryKwhFor(load.eveningKwhDay, global), 0.5) : 0;
  return { meanPsh, yKwhPerKwpMonth, eTargetKwhMonth, kwpNeed, kwp, batteryKwh, roofCapped: rounded > roof };
}
