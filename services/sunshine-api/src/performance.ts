import type { MarketsFile } from "@sunshine/shared";
import type { SiteInfo } from "./sites.js";
import type { MonthTotals, TelemetryStore } from "./telemetry.js";

/**
 * Per-month performance for billing and the rate ratchet (spec §4.6–4.7).
 *
 * W (weather) decides the payment and comes from the satellite oracle, never the meter, so a
 * borrower can't pay less by covering the sensor. Until the weather job lands (step 3.8),
 * W is "typical" (1.00) unless set for a month with set(); the source says which.
 *
 * PR (performance) is meter output ÷ what the weather allowed. Demo mapping: the device's sun
 * index already includes the 0.85 system derate (765 W/kWp = 900 W/m² × 0.85), so
 * PR = 0.85 × sunIndex ÷ W: a healthy system in typical weather reads 0.85, a covered sensor
 * reads low and raises a maintenance ticket.
 */
export const DEMO_SYSTEM_DERATE = 0.85;

export interface WeatherReading {
  W: number;
  source: string;
}

export class WeatherIndex {
  private overrides = new Map<string, WeatherReading>();

  /** W for a site's billing month. */
  get(siteId: string, epochIndex: number): WeatherReading {
    return (
      this.overrides.get(`${siteId}:${epochIndex}`) ??
      this.overrides.get(`${siteId}:*`) ?? { W: 1, source: "assumed typical (no satellite weather job in this demo build)" }
    );
  }

  /** Set W for one month, or for every month from now on (epochIndex "*"). */
  set(siteId: string, epochIndex: number | "*", reading: WeatherReading): void {
    this.overrides.set(`${siteId}:${epochIndex}`, reading);
  }

  /** Every override, for the demo status. */
  list(): Array<{ siteId: string; epoch: number | "*"; W: number; source: string }> {
    return [...this.overrides].map(([key, r]) => {
      const i = key.lastIndexOf(":");
      const e = key.slice(i + 1);
      return { siteId: key.slice(0, i), epoch: e === "*" ? "*" : Number(e), ...r };
    });
  }

  /** Remove overrides for one site, or all. Closed months keep the W they were billed at. */
  clear(siteId?: string): number {
    let n = 0;
    for (const key of [...this.overrides.keys()]) if (!siteId || key.startsWith(`${siteId}:`)) this.overrides.delete(key), n++;
    return n;
  }
}

export interface MonthPerformance {
  epochIndex: number;
  W: number;
  wSource: string;
  /** Device output vs a normal month; null without data. */
  sunIndex: number | null;
  /** Share of the month the meter reported, 0–1. */
  coverage: number;
  pr: number | null;
  scr: number | null;
  /** Days the meter was silent, scaled to a 30-day month. */
  meterSilentDays: number;
}

export function monthPerformance(
  site: SiteInfo,
  epochIndex: number,
  totals: MonthTotals | undefined,
  telemetry: TelemetryStore,
  weather: WeatherIndex,
  file: MarketsFile,
  /** Seconds elapsed in the month (less than a full month for the open one). */
  elapsedSec = telemetry.epochSeconds,
): MonthPerformance {
  const w = weather.get(site.siteId, epochIndex);
  const sunIndex = telemetry.sunIndexOf(site, totals);
  const coverage = totals && elapsedSec > 0 ? Math.min(1, totals.coveredSec / elapsedSec) : 0;
  const pvWh = (totals?.pvWs ?? 0) / 3600;
  const round = (x: number | null, d = 3) => (x === null ? null : Math.round(x * 10 ** d) / 10 ** d);
  return {
    epochIndex,
    W: w.W,
    wSource: w.source,
    sunIndex: round(sunIndex),
    coverage: round(coverage)!,
    pr: round(sunIndex === null ? null : (DEMO_SYSTEM_DERATE * sunIndex) / w.W),
    scr: round(pvWh > 0 ? Math.min(1, (totals?.selfWh ?? 0) / pvWh) : null),
    meterSilentDays: Math.round((1 - coverage) * file.global.daysPerMonth * 10) / 10,
  };
}
