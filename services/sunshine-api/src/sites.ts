import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { aprBuildUp, expectedLoss, flatClimatology, priceSystem, yieldPerKwp } from "@sunshine/pricing";
import { findCity, type LoadItem, type Market, type MarketsFile } from "@sunshine/shared";

/** What solar is worth to this customer, for the savings shown on the dashboard. */
export interface SiteEconomics {
  currency: string;
  currencySymbol: string;
  /** Value of one kWh solar replaces (generator first, then grid), local currency. */
  costPerKwhLocal: number;
  /** Monthly payment, local currency. */
  paymentLocal: number;
  /** Expected monthly saving in a normal-sun month, local currency. */
  expectedSavingLocal: number;
  /** "quote" when booked from an accepted quote; otherwise market defaults or manual values. */
  source: "quote" | "market-default" | "manual";
}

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
  economics: SiteEconomics;
  /** The customer's appliances from their quote; the simulator runs these. */
  loads?: LoadItem[];
  /** The accepted quote this site was booked from, if any. */
  quoteId?: string;
  /** Chat accounts allowed to see and control this site (host-verified sender ids). */
  owners?: SiteOwner[];
  createdAt: string;
}

export interface SiteOwner {
  channel: string;
  senderId: string;
  linkedAt: string;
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
  /** Override defaults: monthly payment and value per kWh, local currency. */
  paymentLocal?: number;
  costPerKwhLocal?: number;
  /** Set when booking from a quote. */
  economics?: SiteEconomics;
  loads?: LoadItem[];
}

export class SiteError extends Error {}

export type PublicSite = Omit<SiteInfo, "owners"> & { linked: boolean };

/** What public reads (dashboard, /sites, the WebSocket) may show: never chat account ids. */
export function publicSite(site: SiteInfo): PublicSite {
  const { owners, ...rest } = site;
  return { ...rest, linked: (owners?.length ?? 0) > 0 };
}

/**
 * Economics for a site with no quote behind it: price the system on the most affordable
 * terms the quote ladder can reach (longest tenor, largest deposit), value solar at the
 * generator cost (else the grid tariff), and expect a normal-sun month at typical PSH.
 * Pass paymentLocal when the real payment is known.
 */
export function defaultEconomics(
  file: MarketsFile,
  market: Market,
  system: { kwp: number; batteryKwh: number },
  overrides: { paymentLocal?: number; costPerKwhLocal?: number } = {},
): SiteEconomics {
  const m = file.markets[market];
  const g = file.global;
  const clim = flatClimatology(m);
  const apr = aprBuildUp(m, g, expectedLoss(clim, g)).apr;
  const price = priceSystem(system, m, { apr, tenorMonths: m.maxTenorMonths, depositShare: g.maxDepositShare });
  const gen = m.generator;
  const generatorCost = gen && gen.petrolLocalPerLitre > 0 ? gen.petrolLocalPerLitre / gen.kwhPerLitre + gen.upkeepLocalPerKwh : 0;
  const costPerKwhLocal = overrides.costPerKwhLocal ?? (generatorCost || m.gridTariffLocalPerKwh);
  return {
    currency: m.currency,
    currencySymbol: m.currencySymbol,
    costPerKwhLocal,
    paymentLocal: overrides.paymentLocal ?? price.installmentLocal,
    expectedSavingLocal: system.kwp * yieldPerKwp(clim, g) * costPerKwhLocal,
    source: overrides.paymentLocal !== undefined || overrides.costPerKwhLocal !== undefined ? "manual" : "market-default",
  };
}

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
      for (const s of saved.sites ?? []) {
        // Sites saved before economics existed get market defaults.
        const economics = s.economics ?? defaultEconomics(file, s.market, s);
        this.sites.set(s.siteId, { ...s, economics });
      }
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
      economics:
        input.economics ??
        defaultEconomics(this.file, place.market, { kwp: input.kwp, batteryKwh: input.batteryKwh ?? 0 }, {
          paymentLocal: input.paymentLocal,
          costPerKwhLocal: input.costPerKwhLocal,
        }),
      ...(input.loads?.length ? { loads: input.loads } : {}),
      ...(input.quoteId ? { quoteId: input.quoteId } : {}),
      createdAt: new Date().toISOString(),
    };
    this.sites.set(site.siteId, site);
    this.save();
    return site;
  }

  /** The site a chat account is linked to, if any. */
  findByOwner(channel: string, senderId: string): SiteInfo | undefined {
    return this.list().find((s) => s.owners?.some((o) => o.channel === channel && o.senderId === senderId));
  }

  /** Link a chat account to a site. An account controls one site: linking again moves it. */
  addOwner(siteId: string, channel: string, senderId: string): SiteInfo {
    const site = this.sites.get(siteId);
    if (!site) throw new SiteError(`unknown site ${siteId}`);
    for (const s of this.sites.values()) {
      if (s.owners?.some((o) => o.channel === channel && o.senderId === senderId)) {
        s.owners = s.owners.filter((o) => !(o.channel === channel && o.senderId === senderId));
      }
    }
    site.owners = [...(site.owners ?? []), { channel, senderId, linkedAt: new Date().toISOString() }];
    this.save();
    return site;
  }

  removeOwner(channel: string, senderId: string): SiteInfo | undefined {
    const site = this.findByOwner(channel, senderId);
    if (!site) return undefined;
    site.owners = (site.owners ?? []).filter((o) => !(o.channel === channel && o.senderId === senderId));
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
