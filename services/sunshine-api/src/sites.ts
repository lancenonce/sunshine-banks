import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { findCity, type Market, type MarketsFile } from "@sunshine/shared";

/** One customer's installation. Cards on the dashboard are these, not fixed demo locations. */
export interface SiteInfo {
  siteId: string;
  customer: { name: string };
  market: Market;
  city: string;
  lat: number;
  lon: number;
  /** Array size the device simulates (spec §11.4): the financed system's kWp. */
  kwp: number;
  batteryKwh: number;
  /** The accepted quote this site was booked from, if any. */
  quoteId?: string;
  createdAt: string;
}

export interface RegisterSite {
  customerName: string;
  /** A city from markets.json (e.g. "abuja"), or give lat/lon + cityLabel + market. */
  city?: string;
  lat?: number;
  lon?: number;
  cityLabel?: string;
  market?: Market;
  kwp: number;
  batteryKwh?: number;
  quoteId?: string;
}

export class SiteError extends Error {}

const slug = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "site";

/**
 * Customer sites, persisted to a JSON file so they survive API restarts.
 * Moves into SQLite with the rest of the read model in step 2.3.
 */
export class SiteStore {
  private sites = new Map<string, SiteInfo>();

  constructor(
    private readonly file: MarketsFile,
    /** JSON file path; omit for in-memory only (tests). */
    private readonly path?: string,
  ) {
    if (path && existsSync(path)) {
      const saved = JSON.parse(readFileSync(path, "utf8")) as { sites?: SiteInfo[] };
      for (const s of saved.sites ?? []) this.sites.set(s.siteId, s);
    }
  }

  list(): SiteInfo[] {
    return [...this.sites.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  get(siteId: string): SiteInfo | undefined {
    return this.sites.get(siteId);
  }

  register(input: RegisterSite): SiteInfo {
    const name = input.customerName.trim();
    if (!name) throw new SiteError("customerName is required");
    if (!(input.kwp > 0)) throw new SiteError("kwp must be positive");

    let place: { market: Market; city: string; lat: number; lon: number };
    if (input.city) {
      const c = findCity(input.city, this.file);
      if (!c) throw new SiteError(`unknown city "${input.city}"; known: ${Object.keys(this.file.cities).join(", ")}`);
      if (input.market && input.market !== c.market) throw new SiteError(`${c.label} is not in ${input.market}`);
      place = { market: c.market, city: c.label, lat: c.lat, lon: c.lon };
    } else if (input.lat !== undefined && input.lon !== undefined && input.market) {
      place = { market: input.market, city: input.cityLabel?.trim() || "Unknown", lat: input.lat, lon: input.lon };
    } else {
      throw new SiteError("give city, or lat + lon + market");
    }

    const prefix = slug(place.city);
    let n = 1;
    while (this.sites.has(`${prefix}-${String(n).padStart(3, "0")}`)) n += 1;
    const site: SiteInfo = {
      siteId: `${prefix}-${String(n).padStart(3, "0")}`,
      customer: { name },
      ...place,
      kwp: input.kwp,
      batteryKwh: input.batteryKwh ?? 0,
      ...(input.quoteId ? { quoteId: input.quoteId } : {}),
      createdAt: new Date().toISOString(),
    };
    this.sites.set(site.siteId, site);
    this.save();
    return site;
  }

  remove(siteId: string): boolean {
    const had = this.sites.delete(siteId);
    if (had) this.save();
    return had;
  }

  private save(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ sites: this.list() }, null, 2));
    renameSync(tmp, this.path);
  }
}
