import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Climatology } from "@sunshine/pricing";

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"] as const;

/**
 * NASA POWER 2001–2025 climatology, ALLSKY_SFC_SW_DWN (kWh/m²/day), fetched 2026-12-04.
 * Used when the API is unreachable and nothing is cached (spec §13 fallback).
 */
const BUNDLED: Array<{ name: string; lat: number; lon: number; monthlyPsh: number[] }> = [
  { name: "lagos", lat: 6.52, lon: 3.38, monthlyPsh: [4.9169, 4.7887, 4.9822, 5.0297, 4.6766, 3.9456, 3.8198, 4.11, 4.1983, 4.6517, 5.0242, 4.9637] },
  { name: "kigali", lat: -1.95, lon: 30.06, monthlyPsh: [5.0191, 5.2073, 4.9879, 4.7854, 4.8312, 4.9786, 5.1979, 5.039, 5.1422, 4.9862, 4.7323, 4.7873] },
];

export interface ClimatologyResult extends Climatology {
  /** sha256 of the raw API response (keccak on-chain later), or of the bundled values. */
  sourceHash?: string;
  gridLat: number;
  gridLon: number;
}

export type Fetcher = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** POWER's climatology grid is ~0.5°; snapping keeps the cache small and hits shared. */
export const snap = (x: number) => Math.round(x * 2) / 2;

export function powerClimatologyUrl(lat: number, lon: number): string {
  return `https://power.larc.nasa.gov/api/temporal/climatology/point?parameters=ALLSKY_SFC_SW_DWN&community=RE&longitude=${lon}&latitude=${lat}&format=JSON`;
}

export function parsePowerClimatology(raw: string): number[] {
  const json = JSON.parse(raw) as { properties?: { parameter?: { ALLSKY_SFC_SW_DWN?: Record<string, number> } } };
  const p = json.properties?.parameter?.ALLSKY_SFC_SW_DWN;
  if (!p) throw new Error("POWER response missing ALLSKY_SFC_SW_DWN");
  const values = MONTHS.map((m) => p[m]);
  // POWER uses -999 for missing data.
  if (values.some((v) => typeof v !== "number" || !Number.isFinite(v) || v <= 0)) {
    throw new Error("POWER response has missing monthly values");
  }
  return values as number[];
}

function distanceDeg(aLat: number, aLon: number, bLat: number, bLon: number): number {
  return Math.hypot(aLat - bLat, aLon - bLon);
}

export class ClimatologyService {
  private memo = new Map<string, ClimatologyResult>();

  constructor(
    private readonly opts: { cacheDir: string; offline?: boolean; fetcher?: Fetcher; timeoutMs?: number; log?: (msg: string) => void },
  ) {
    mkdirSync(opts.cacheDir, { recursive: true });
  }

  /** Never throws: live POWER → disk cache → bundled nearby city → undefined (caller uses market default). */
  async get(lat: number, lon: number): Promise<ClimatologyResult | undefined> {
    const gridLat = snap(lat);
    const gridLon = snap(lon);
    const key = `${gridLat}_${gridLon}`;
    const memo = this.memo.get(key);
    if (memo) return memo;

    const cacheFile = join(this.opts.cacheDir, `power-clim-${key}.json`);
    if (existsSync(cacheFile)) {
      try {
        const raw = readFileSync(cacheFile, "utf8");
        const result = this.fromRaw(raw, gridLat, gridLon, "nasa-power (cached)");
        this.memo.set(key, result);
        return result;
      } catch (e) {
        this.opts.log?.(`climatology cache unreadable (${cacheFile}): ${(e as Error).message}`);
      }
    }

    if (!this.opts.offline) {
      try {
        const raw = await this.fetchRaw(powerClimatologyUrl(gridLat, gridLon));
        const result = this.fromRaw(raw, gridLat, gridLon, "nasa-power");
        writeFileSync(cacheFile, raw);
        this.memo.set(key, result);
        return result;
      } catch (e) {
        this.opts.log?.(`POWER climatology fetch failed for ${key}: ${(e as Error).message}`);
      }
    }

    const near = BUNDLED.map((b) => ({ b, d: distanceDeg(lat, lon, b.lat, b.lon) })).sort((x, y) => x.d - y.d)[0];
    if (near && near.d <= 1.5) {
      const sourceHash = createHash("sha256").update(JSON.stringify(near.b.monthlyPsh)).digest("hex");
      return { monthlyPsh: near.b.monthlyPsh, source: `nasa-power (bundled ${near.b.name})`, sourceHash, gridLat, gridLon };
    }
    return undefined;
  }

  private fromRaw(raw: string, gridLat: number, gridLon: number, source: string): ClimatologyResult {
    const monthlyPsh = parsePowerClimatology(raw);
    const sourceHash = createHash("sha256").update(raw).digest("hex");
    return { monthlyPsh, source, sourceHash, gridLat, gridLon };
  }

  private async fetchRaw(url: string): Promise<string> {
    const fetcher: Fetcher = this.opts.fetcher ?? ((u, init) => fetch(u, init));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs ?? 8000);
    try {
      const res = await fetcher(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } finally {
      clearTimeout(timer);
    }
  }
}
