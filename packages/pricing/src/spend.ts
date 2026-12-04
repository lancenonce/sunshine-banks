import type { GlobalConfig, LoadItem, MarketConfig, MarketsFile, QuoteInput } from "@sunshine/shared";

export interface SpendBreakdown {
  /** Grid bill, local currency per month. */
  cGrid: number;
  /** Generator fuel (+ upkeep share), local currency per month. 0 outside NG. */
  cGen: number;
  /** Total spend on power today, local per month (spec §4.2 C). */
  c: number;
}

export interface LoadBreakdown {
  /** Total load, kWh per month (spec §4.2 E_load). */
  eLoadKwhMonth: number;
  /** Daytime share of energy, kWh per day. */
  daytimeKwhDay: number;
  /** Evening/night share of energy, kWh per day. */
  eveningKwhDay: number;
  /** Weighted daytime share of total energy (0..1). */
  daytimeShare: number;
}

/** Spec §4.2: what the borrower spends on power today. */
export function currentSpend(input: QuoteInput, market: MarketConfig, global: GlobalConfig): SpendBreakdown {
  if (input.gridSpendLocalPerMonth < 0) throw new Error("gridSpendLocalPerMonth must be >= 0");
  const cGrid = input.gridSpendLocalPerMonth;
  const fuelWeekly = input.generatorFuelLocalPerWeek ?? 0;
  if (fuelWeekly < 0) throw new Error("generatorFuelLocalPerWeek must be >= 0");
  const cGen = market.generator ? fuelWeekly * global.weeksPerMonth * (1 + market.generator.upkeepShare) : 0;
  return { cGrid, cGen, c: cGrid + cGen };
}

function daytimeShareOf(load: LoadItem, file: MarketsFile): number {
  if (load.daytimeShare !== undefined) return load.daytimeShare;
  return file.appliances[load.name.toLowerCase()]?.daytimeShare ?? 0.5;
}

/** Spec §4.2 E_load, split into daytime and evening energy. */
export function loadEnergy(loads: LoadItem[], file: MarketsFile): LoadBreakdown {
  let dayWh = 0;
  let eveWh = 0;
  for (const l of loads) {
    if (l.watts < 0 || l.hoursPerDay < 0 || l.hoursPerDay > 24) throw new Error(`invalid load "${l.name}"`);
    const share = daytimeShareOf(l, file);
    if (share < 0 || share > 1) throw new Error(`daytimeShare for "${l.name}" must be in [0, 1]`);
    const whDay = l.watts * l.hoursPerDay * (l.count ?? 1);
    dayWh += whDay * share;
    eveWh += whDay * (1 - share);
  }
  const totalDay = (dayWh + eveWh) / 1000;
  return {
    eLoadKwhMonth: totalDay * file.global.daysPerMonth,
    daytimeKwhDay: dayWh / 1000,
    eveningKwhDay: eveWh / 1000,
    daytimeShare: totalDay > 0 ? dayWh / 1000 / totalDay : 0,
  };
}
