export type Market = "RW" | "NG";
export const MARKETS: readonly Market[] = ["RW", "NG"] as const;

export interface ExpectedLossConfig {
  base: number;
  variabilityFactor: number;
  newMarketPenalty: number;
  newMarketLoanThreshold: number;
  installerBonusMax: number;
}

export interface GlobalConfig {
  prDesign: number;
  costOfFunds: number;
  servicing: number;
  sereelFee: number;
  expectedLoss: ExpectedLossConfig;
  battery: { depthOfDischarge: number; sizingFactor: number };
  defaultRoofMaxKwp: number;
  kwpStep: number;
  maxDepositShare: number;
  daysPerMonth: number;
  weeksPerMonth: number;
  /** One epoch = one billing month. Demo compresses it (spec §6: EPOCH_SECONDS). */
  epoch: {
    demoSeconds: number;
    productionSeconds: number;
    /**
     * Demo only: average PV watts per kWp that counts as a normal month's sun
     * (900 W/m² × 0.85 derate, the simulator's default light). Device sun index = avg PV ÷ this.
     */
    referencePvWattsPerKwp: number;
  };
  /** Spec §4.6: weather-flexed monthly payment. */
  weatherFlex: WeatherFlexConfig;
  /** Spec §4.7: meter-driven rate ratchet. */
  ratchet: RatchetConfig;
  /** Spec §4.8: local payment rises at most quarterlyRiseCap per quarter. */
  fx: { quarterlyRiseCap: number; epochsPerQuarter: number };
  /** Spec §4.10 / §6.3: investor yield. */
  pool: { liquidReserveShare: number; ewmaAlpha: number; realisedAfterEpochs: number };
}

export interface RatchetConfig {
  reviewEveryEpochsDemo: number;
  reviewEveryEpochsProduction: number;
  prGood: number;
  prPoor: number;
  poorRunEpochs: number;
  scrGood: number;
  lateGraceDays: number;
  lateSevereDays: number;
  goodDiscount: number;
  scrDiscount: number;
  penaltyStep: number;
  penaltyCap: number;
  discountCap: number;
  silentDays: number;
}

export interface WeatherFlexConfig {
  /** A cloudy month never takes the payment below this share of I (0.80). */
  floor: number;
  /** Weather balance cap, in instalments (2 → balance ≤ 2 × I). */
  balanceCapInstallments: number;
  /** Months after the tenor in which any remaining weather balance is paid off. */
  maxExtensionMonths: number;
  /** Oracle sanity bounds: a W outside [wMin, wMax] is rejected. */
  wMin: number;
  wMax: number;
}

export interface GeneratorConfig {
  petrolLocalPerLitre: number;
  kwhPerLitre: number;
  upkeepLocalPerKwh: number;
  /** Extra share added on top of weekly fuel spend (spec §4.2 upkeepShare). */
  upkeepShare: number;
}

export interface MarketConfig {
  name: string;
  currency: string;
  currencySymbol: string;
  fxLocalPerUsd: number;
  devaluationScenario: number;
  typicalPsh: number;
  fxPremium: number;
  costPerKwpUsd: number;
  costPerKwhBatteryUsd: number;
  installFlatUsd: number;
  maxTenorMonths: number;
  defaultTenorMonths: number;
  minDepositShare: number;
  affordabilityAlpha: number;
  gridTariffLocalPerKwh: number;
  generator: GeneratorConfig | null;
  /** Local time offset, used for "today" energy totals. */
  utcOffsetHours: number;
  demoPersona: string;
  demoSite: { siteId: string; city: string; kwpVirtual: number };
}

export interface ApplianceDefault {
  label: string;
  watts: number;
  hoursPerDay: number;
  /** Share of this load's energy used in daylight (0..1). */
  daytimeShare: number;
}

export interface City {
  label: string;
  market: Market;
  lat: number;
  lon: number;
}

export interface MarketsFile {
  version: string;
  global: GlobalConfig;
  markets: Record<Market, MarketConfig>;
  appliances: Record<string, ApplianceDefault>;
  cities: Record<string, City>;
}

/** One appliance line in a borrower's load list. */
export interface LoadItem {
  name: string;
  watts: number;
  hoursPerDay: number;
  /** Share used in daylight (0..1). Defaults from the appliance table, else 0.5. */
  daytimeShare?: number;
  /** Number of units. Defaults to 1. */
  count?: number;
}

/** Inputs to the pricing engine (spec §4.1). */
export interface QuoteInput {
  market: Market;
  lat: number;
  lon: number;
  gridSpendLocalPerMonth: number;
  generatorFuelLocalPerWeek?: number;
  outageHoursPerDay?: number;
  loads: LoadItem[];
  roofMaxKwp?: number;
  wantsBattery: boolean;
  /** Deposit the borrower offers, USD. Engine enforces the market minimum. */
  requestedDepositUsd?: number;
  /** Which memory version these inputs came from (spec §7B.5). */
  memoryRef?: string;
}

/** Live telemetry from a device (spec §10.2). Unsigned. */
export interface Telemetry {
  /** Device id, e.g. "clip-7f3a" or "cores3-01". */
  d: string;
  /** Unix seconds. */
  t: number;
  /** PV power, W. */
  pW: number;
  /** Consumption (load), W. */
  cW: number;
  /** Grid power, W. Positive = import, negative = export. */
  gW: number;
  /** Battery power, W. Positive = charging, negative = discharging. */
  bW?: number;
  /** Battery state of charge, 0–100 %. */
  soc?: number;
  /** Which controllable appliances are on (1) or off (0), in controllableAppliances() order. */
  apps?: number[];
  v?: number;
  lux?: number;
  inv?: { pW?: number; soc?: number };
  /** Bit field, see TELEMETRY_FLAGS. */
  flags: number;
  siteId?: string;
}

export const TELEMETRY_FLAGS = {
  /** No solar panel (the DLight on the CoreS3) is connected: pW is 0 because nothing is measured. */
  NO_PANEL: 1,
} as const;

export const hasNoPanel = (flags: number | undefined): boolean => ((flags ?? 0) & TELEMETRY_FLAGS.NO_PANEL) !== 0;
