import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ApplianceDefault, City, LoadItem, Market, MarketConfig, MarketsFile } from "./types.js";
import { MARKETS } from "./types.js";

/** Repo-root config/markets.json, resolved from src/ or dist/ alike. */
export const DEFAULT_MARKETS_PATH = fileURLToPath(new URL("../../../config/markets.json", import.meta.url));

let cached: MarketsFile | undefined;

function assertNumber(v: unknown, path: string): void {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`markets.json: ${path} must be a finite number`);
}

/** Throws with a precise path if the file is malformed. */
export function validateMarkets(raw: unknown): MarketsFile {
  if (!raw || typeof raw !== "object") throw new Error("markets.json: not an object");
  const f = raw as MarketsFile;
  if (!f.global || !f.markets || !f.appliances || !f.cities) {
    throw new Error("markets.json: missing one of global, markets, appliances, cities");
  }
  for (const key of ["prDesign", "costOfFunds", "servicing", "sereelFee", "defaultRoofMaxKwp", "kwpStep", "maxDepositShare"] as const) {
    assertNumber(f.global[key], `global.${key}`);
  }
  assertNumber(f.global.epoch?.demoSeconds, "global.epoch.demoSeconds");
  assertNumber(f.global.epoch?.productionSeconds, "global.epoch.productionSeconds");
  assertNumber(f.global.epoch?.referencePvWattsPerKwp, "global.epoch.referencePvWattsPerKwp");
  for (const key of ["floor", "balanceCapInstallments", "maxExtensionMonths", "wMin", "wMax"] as const) {
    assertNumber(f.global.weatherFlex?.[key], `global.weatherFlex.${key}`);
  }
  for (const key of [
    "reviewEveryEpochsDemo", "reviewEveryEpochsProduction", "prGood", "prPoor", "poorRunEpochs", "scrGood",
    "lateGraceDays", "lateSevereDays", "goodDiscount", "scrDiscount", "penaltyStep", "penaltyCap", "discountCap", "silentDays",
  ] as const) {
    assertNumber(f.global.ratchet?.[key], `global.ratchet.${key}`);
  }
  assertNumber(f.global.fx?.quarterlyRiseCap, "global.fx.quarterlyRiseCap");
  assertNumber(f.global.fx?.epochsPerQuarter, "global.fx.epochsPerQuarter");
  for (const key of ["liquidReserveShare", "ewmaAlpha", "realisedAfterEpochs"] as const) {
    assertNumber(f.global.pool?.[key], `global.pool.${key}`);
  }
  for (const m of MARKETS) {
    const c = f.markets[m];
    if (!c) throw new Error(`markets.json: missing market ${m}`);
    for (const key of [
      "fxLocalPerUsd", "typicalPsh", "fxPremium", "costPerKwpUsd", "costPerKwhBatteryUsd", "installFlatUsd",
      "maxTenorMonths", "defaultTenorMonths", "minDepositShare", "affordabilityAlpha", "gridTariffLocalPerKwh",
    ] as const) {
      assertNumber(c[key], `markets.${m}.${key}`);
    }
    if (c.defaultTenorMonths > c.maxTenorMonths) throw new Error(`markets.json: ${m} default tenor exceeds max`);
  }
  for (const [name, a] of Object.entries(f.appliances)) {
    assertNumber(a.watts, `appliances.${name}.watts`);
    assertNumber(a.hoursPerDay, `appliances.${name}.hoursPerDay`);
    assertNumber(a.daytimeShare, `appliances.${name}.daytimeShare`);
  }
  for (const [name, c] of Object.entries(f.cities)) {
    if (!MARKETS.includes(c.market)) throw new Error(`markets.json: cities.${name}.market invalid`);
    assertNumber(c.lat, `cities.${name}.lat`);
    assertNumber(c.lon, `cities.${name}.lon`);
  }
  return f;
}

export function loadMarkets(path: string = DEFAULT_MARKETS_PATH): MarketsFile {
  if (path === DEFAULT_MARKETS_PATH && cached) return cached;
  const parsed = validateMarkets(JSON.parse(readFileSync(path, "utf8")));
  if (path === DEFAULT_MARKETS_PATH) cached = parsed;
  return parsed;
}

export function marketConfig(market: Market, file: MarketsFile = loadMarkets()): MarketConfig {
  return file.markets[market];
}

/** Case/space-insensitive city lookup: "Port Harcourt" → port-harcourt. */
export function findCity(name: string, file: MarketsFile = loadMarkets()): (City & { id: string }) | undefined {
  const id = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const c = file.cities[id];
  return c ? { id, ...c } : undefined;
}

export function applianceDefault(name: string, file: MarketsFile = loadMarkets()): ApplianceDefault | undefined {
  return file.appliances[name.trim().toLowerCase()];
}

/** Build a LoadItem from an appliance key using table defaults, with overrides. */
export function loadFromAppliance(
  name: string,
  overrides: Partial<LoadItem> = {},
  file: MarketsFile = loadMarkets(),
): LoadItem {
  const d = applianceDefault(name, file);
  if (!d) throw new Error(`Unknown appliance "${name}"`);
  return { name, watts: d.watts, hoursPerDay: d.hoursPerDay, daytimeShare: d.daytimeShare, count: 1, ...overrides };
}

/**
 * Length of one epoch (one billing month) in seconds. Demo mode compresses a month to
 * global.epoch.demoSeconds (60 s); EPOCH_SECONDS in the environment overrides both.
 */
export function epochSeconds(file: MarketsFile, opts: { demo?: boolean; env?: NodeJS.ProcessEnv } = {}): number {
  const override = Number(opts.env?.EPOCH_SECONDS);
  if (Number.isFinite(override) && override > 0) return override;
  return (opts.demo ?? true) ? file.global.epoch.demoSeconds : file.global.epoch.productionSeconds;
}
