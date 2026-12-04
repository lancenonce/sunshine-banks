import type { MarketConfig } from "@sunshine/shared";

/** Monthly mean peak sun hours (kWh/m²/day), January..December (spec §5). */
export interface Climatology {
  monthlyPsh: number[];
  /** Where the numbers came from, e.g. "nasa-power" or "market-default". */
  source: string;
}

/** Flat climatology from the market's typical PSH, used when satellite data is unavailable. */
export function flatClimatology(market: MarketConfig): Climatology {
  return { monthlyPsh: Array(12).fill(market.typicalPsh), source: "market-default" };
}

export function mean(xs: number[]): number {
  if (xs.length === 0) throw new Error("mean of empty array");
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

/** Population standard deviation. */
export function std(xs: number[]): number {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
}

export function assertClimatology(c: Climatology): void {
  if (c.monthlyPsh.length !== 12) throw new Error("climatology needs 12 monthly values");
  if (c.monthlyPsh.some((v) => !Number.isFinite(v) || v <= 0 || v > 12)) {
    throw new Error("climatology PSH values must be in (0, 12]");
  }
}
