import type { Market, MarketsFile, Telemetry } from "@sunshine/shared";

/** Gaps longer than this are not integrated (device offline, not "producing for an hour"). */
const MAX_GAP_SEC = 60;
/** A site is "online" if it reported within this window. */
export const ONLINE_WINDOW_SEC = 30;
const RECENT_LIMIT = 360; // 1 h at 10 s, 12 min at 2 s

export interface SiteInfo {
  siteId: string;
  market: Market;
  city: string;
  lat: number;
  lon: number;
  /** Virtual array size the demo device simulates (spec §11.4). */
  kwp: number;
}

export interface Reading extends Telemetry {
  siteId: string;
  /** Server receive time, unix seconds (device clocks can drift). */
  receivedAt: number;
}

export interface DayTotals {
  /** Local date (site market timezone), YYYY-MM-DD. */
  date: string;
  whProduced: number;
  whConsumed: number;
  whImported: number;
  whExported: number;
  /** Solar Wh used on site: produced − exported. */
  whSelfConsumed: number;
  readings: number;
}

export interface SiteLive {
  site: SiteInfo;
  online: boolean;
  last?: Reading;
  today: DayTotals & { selfConsumption: number | null; solarShare: number | null };
  devices: string[];
}

const emptyDay = (date: string): DayTotals => ({
  date,
  whProduced: 0,
  whConsumed: 0,
  whImported: 0,
  whExported: 0,
  whSelfConsumed: 0,
  readings: 0,
});

export function localDate(unixSec: number, utcOffsetHours: number): string {
  return new Date((unixSec + utcOffsetHours * 3600) * 1000).toISOString().slice(0, 10);
}

/** In-memory live telemetry; persistence arrives with SQLite in step 2.3. */
export class TelemetryStore {
  private sites = new Map<string, SiteInfo>();
  private last = new Map<string, Reading>();
  private day = new Map<string, DayTotals>();
  private recent = new Map<string, Reading[]>();
  private devices = new Map<string, Set<string>>();
  private listeners = new Set<(live: SiteLive, reading: Reading) => void>();

  constructor(
    private readonly file: MarketsFile,
    private readonly now: () => number = () => Date.now() / 1000,
  ) {
    for (const m of Object.values(file.markets)) {
      const city = file.cities[m.demoSite.city];
      if (!city) continue;
      this.sites.set(m.demoSite.siteId, {
        siteId: m.demoSite.siteId,
        market: city.market,
        city: city.label,
        lat: city.lat,
        lon: city.lon,
        kwp: m.demoSite.kwpVirtual,
      });
    }
  }

  listSites(): SiteInfo[] {
    return [...this.sites.values()];
  }

  getSite(siteId: string): SiteInfo | undefined {
    return this.sites.get(siteId);
  }

  onReading(fn: (live: SiteLive, reading: Reading) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Store a reading and integrate energy since the site's previous reading. */
  ingest(t: Telemetry & { siteId: string }): SiteLive {
    const site = this.sites.get(t.siteId);
    if (!site) throw new Error(`unknown site ${t.siteId}`);
    const receivedAt = this.now();
    const reading: Reading = { ...t, receivedAt };
    const offset = this.file.markets[site.market].utcOffsetHours;
    const date = localDate(receivedAt, offset);

    let totals = this.day.get(site.siteId);
    if (!totals || totals.date !== date) {
      totals = emptyDay(date);
      this.day.set(site.siteId, totals);
    }

    const prev = this.last.get(site.siteId);
    if (prev) {
      const dt = receivedAt - prev.receivedAt;
      if (dt > 0 && dt <= MAX_GAP_SEC) {
        // Trapezoid rule over the interval (W × s → Wh).
        const avg = (a: number, b: number) => ((a + b) / 2) * (dt / 3600);
        const pv = avg(Math.max(0, prev.pW), Math.max(0, reading.pW));
        const load = avg(Math.max(0, prev.cW), Math.max(0, reading.cW));
        const imp = avg(Math.max(0, prev.gW), Math.max(0, reading.gW));
        const exp = avg(Math.max(0, -prev.gW), Math.max(0, -reading.gW));
        totals.whProduced += pv;
        totals.whConsumed += load;
        totals.whImported += imp;
        totals.whExported += exp;
        totals.whSelfConsumed += Math.max(0, pv - exp);
      }
    }
    totals.readings += 1;

    this.last.set(site.siteId, reading);
    const buf = this.recent.get(site.siteId) ?? [];
    buf.push(reading);
    if (buf.length > RECENT_LIMIT) buf.splice(0, buf.length - RECENT_LIMIT);
    this.recent.set(site.siteId, buf);
    const devs = this.devices.get(site.siteId) ?? new Set<string>();
    devs.add(reading.d);
    this.devices.set(site.siteId, devs);

    const live = this.live(site.siteId)!;
    for (const fn of this.listeners) {
      try {
        fn(live, reading);
      } catch {
        // A broken listener must not stop ingestion.
      }
    }
    return live;
  }

  live(siteId: string): SiteLive | undefined {
    const site = this.sites.get(siteId);
    if (!site) return undefined;
    const last = this.last.get(siteId);
    const offset = this.file.markets[site.market].utcOffsetHours;
    const today = localDate(this.now(), offset);
    const stored = this.day.get(siteId);
    const totals = stored && stored.date === today ? stored : emptyDay(today);
    return {
      site,
      online: !!last && this.now() - last.receivedAt <= ONLINE_WINDOW_SEC,
      last,
      today: {
        ...totals,
        selfConsumption: totals.whProduced > 0 ? totals.whSelfConsumed / totals.whProduced : null,
        solarShare: totals.whConsumed > 0 ? Math.min(1, totals.whSelfConsumed / totals.whConsumed) : null,
      },
      devices: [...(this.devices.get(siteId) ?? [])],
    };
  }

  recentReadings(siteId: string): Reading[] {
    return [...(this.recent.get(siteId) ?? [])];
  }
}
