import { controllableAppliances, hasNoPanel, type ControllableAppliance, type MarketsFile, type Telemetry } from "@sunshine/shared";
import type { Db } from "./db.js";
import { publicSite, type PublicSite, type SiteInfo, type SiteStore } from "./sites.js";

export type { SiteInfo };

/** Gaps longer than this are not integrated (device offline, not "producing for an hour"). */
const MAX_GAP_SEC = 60;
/** A site is "online" if it reported within this window. */
export const ONLINE_WINDOW_SEC = 30;
const RECENT_LIMIT = 360; // 1 h at 10 s, 12 min at 2 s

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

/**
 * One billing month (an epoch; 60 s in the demo). Saving = expected monthly saving × the sun
 * index the device measured (capped at 1: savings can't exceed what they spend today). The
 * open month fills in with elapsed time. Gaps in device data don't count as lost savings;
 * `coverage` says how much of the month the device reported.
 */
export interface MonthSummary {
  index: number;
  /** Unix seconds. */
  startsAt: number;
  endsAt: number;
  /** Average PV so far ÷ normal-sun PV (1.0 = a normal month); null before any data. */
  sunIndex: number | null;
  /** Share of the month (elapsed so far, for the open one) with device data, 0–1. */
  coverage: number;
  savedLocal: number;
  paymentLocal: number;
  expectedSavingLocal: number;
}

export interface ApplianceState extends ControllableAppliance {
  /** From the device's last reading; null when the device hasn't reported switch states. */
  on: boolean | null;
}

export interface SiteLive {
  site: PublicSite;
  appliances: ApplianceState[];
  online: boolean;
  /** Whether the meter's solar panel (DLight) is connected, from the last reading; null before any. */
  panel: "connected" | "missing" | null;
  last?: Reading;
  today: DayTotals & {
    selfConsumption: number | null;
    solarShare: number | null;
    /** Home energy supplied by the solar system (direct + battery): consumed − imported. */
    whFromSolar: number;
    /** whFromSolar × the customer's cost per kWh it replaced. */
    savedLocal: number;
  };
  month: MonthSummary;
  lastMonth: MonthSummary | null;
  devices: string[];
}

/** Raw meter totals for one billing month. */
export interface MonthTotals {
  index: number;
  /** PV energy in W·s. */
  pvWs: number;
  /** Seconds of the month the device reported. */
  coveredSec: number;
  /** Solar Wh used on site (produced − exported). */
  selfWh: number;
}
type EpochAcc = MonthTotals;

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

/**
 * Live telemetry. Readings and today's totals live in memory (display only); each closed
 * billing month's totals are saved to SQLite, which agreements bill from.
 */
export class TelemetryStore {
  private last = new Map<string, Reading>();
  private day = new Map<string, DayTotals>();
  private recent = new Map<string, Reading[]>();
  private devices = new Map<string, Set<string>>();
  private epochs = new Map<string, EpochAcc>();
  private closedMonths = new Map<string, EpochAcc>();
  private listeners = new Set<(live: SiteLive, reading: Reading) => void>();

  constructor(
    private readonly file: MarketsFile,
    private readonly sites: SiteStore,
    private readonly now: () => number = () => Date.now() / 1000,
    /** One billing month in seconds (60 in the demo). */
    private readonly epochSec: number = file.global.epoch.demoSeconds,
    private readonly db?: Db,
  ) {}

  get epochSeconds(): number {
    return this.epochSec;
  }

  /** The store's clock, unix seconds. */
  nowSec(): number {
    return this.now();
  }

  /** Index of the billing month that contains `now`. */
  currentEpoch(): number {
    return Math.floor(this.now() / this.epochSec);
  }

  /** A month's meter totals: in memory if recent, else from SQLite; undefined if the device never reported. */
  monthTotals(siteId: string, index: number): MonthTotals | undefined {
    for (const acc of [this.epochs.get(siteId), this.closedMonths.get(siteId)]) {
      if (acc && acc.index === index) return { ...acc };
    }
    const row = this.db
      ?.prepare("SELECT idx, pv_ws, covered_sec, self_wh FROM site_months WHERE site_id = ? AND idx = ?")
      .get(siteId, index) as { idx: number; pv_ws: number; covered_sec: number; self_wh: number } | undefined;
    return row ? { index: row.idx, pvWs: row.pv_ws, coveredSec: row.covered_sec, selfWh: row.self_wh } : undefined;
  }

  /** Device sun index for a month: average PV ÷ normal-sun PV for this system. */
  sunIndexOf(site: SiteInfo, m: MonthTotals | undefined): number | null {
    const refW = site.kwp * this.file.global.epoch.referencePvWattsPerKwp;
    return m && m.coveredSec > 0 && refW > 0 ? m.pvWs / m.coveredSec / refW : null;
  }

  private saveMonth(siteId: string, m: MonthTotals): void {
    this.db
      ?.prepare("INSERT OR REPLACE INTO site_months (site_id, idx, pv_ws, covered_sec, self_wh) VALUES (?, ?, ?, ?, ?)")
      .run(siteId, m.index, m.pvWs, m.coveredSec, m.selfWh);
  }

  listSites(): SiteInfo[] {
    return this.sites.list();
  }

  getSite(siteId: string): SiteInfo | undefined {
    return this.sites.get(siteId);
  }

  /** Drop a removed site's readings and totals. */
  forget(siteId: string): void {
    this.last.delete(siteId);
    this.day.delete(siteId);
    this.recent.delete(siteId);
    this.devices.delete(siteId);
    this.epochs.delete(siteId);
    this.closedMonths.delete(siteId);
    this.db?.prepare("DELETE FROM site_months WHERE site_id = ?").run(siteId);
  }

  /** The site's accumulator for epoch `index`, closing the previous one if it rolled over. */
  private epochAcc(siteId: string, index: number): EpochAcc {
    let acc = this.epochs.get(siteId);
    if (acc && acc.index === index) return acc;
    if (acc) {
      this.closedMonths.set(siteId, acc);
      this.saveMonth(siteId, acc);
    }
    acc = { index, pvWs: 0, coveredSec: 0, selfWh: 0 };
    this.epochs.set(siteId, acc);
    return acc;
  }

  private summarize(site: SiteInfo, acc: EpochAcc, open: boolean): MonthSummary {
    const { expectedSavingLocal, paymentLocal } = site.economics;
    const startsAt = acc.index * this.epochSec;
    const elapsed = open ? Math.min(this.epochSec, Math.max(0, this.now() - startsAt)) : this.epochSec;
    const sunIndex = this.sunIndexOf(site, acc);
    return {
      index: acc.index,
      startsAt,
      endsAt: startsAt + this.epochSec,
      sunIndex,
      coverage: elapsed > 0 ? Math.min(1, acc.coveredSec / elapsed) : 0,
      savedLocal: expectedSavingLocal * Math.min(1, sunIndex ?? 0) * (elapsed / this.epochSec),
      paymentLocal,
      expectedSavingLocal,
    };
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

    const acc = this.epochAcc(site.siteId, Math.floor(receivedAt / this.epochSec));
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
        // Without a panel nothing measures the sun: that time isn't solar data, so it can't
        // score as poor performance (or raise a maintenance ticket). It counts as meter gap.
        if (!hasNoPanel(prev.flags) && !hasNoPanel(reading.flags)) {
          acc.pvWs += pv * 3600;
          acc.coveredSec += dt;
          acc.selfWh += Math.max(0, pv - exp);
        }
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
    const whFromSolar = Math.max(0, totals.whConsumed - totals.whImported);

    const index = Math.floor(this.now() / this.epochSec);
    const open = this.epochs.get(siteId);
    const closed = this.closedMonths.get(siteId);
    const current = open && open.index === index ? open : { index, pvWs: 0, coveredSec: 0, selfWh: 0 };
    const previous = open && open.index === index - 1 ? open : closed && closed.index === index - 1 ? closed : undefined;
    return {
      site: publicSite(site),
      appliances: controllableAppliances(site.loads).map((a) => ({
        ...a,
        on: last?.apps && a.index < last.apps.length ? last.apps[a.index] === 1 : null,
      })),
      online: !!last && this.now() - last.receivedAt <= ONLINE_WINDOW_SEC,
      panel: last ? (hasNoPanel(last.flags) ? "missing" : "connected") : null,
      last,
      today: {
        ...totals,
        selfConsumption: totals.whProduced > 0 ? totals.whSelfConsumed / totals.whProduced : null,
        solarShare: totals.whConsumed > 0 ? Math.min(1, whFromSolar / totals.whConsumed) : null,
        whFromSolar,
        savedLocal: (whFromSolar / 1000) * site.economics.costPerKwhLocal,
      },
      month: this.summarize(site, current, true),
      lastMonth: previous ? this.summarize(site, previous, false) : null,
      devices: [...(this.devices.get(siteId) ?? [])],
    };
  }

  recentReadings(siteId: string): Reading[] {
    return [...(this.recent.get(siteId) ?? [])];
  }
}
