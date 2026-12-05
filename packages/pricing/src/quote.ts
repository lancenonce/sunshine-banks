import type { MarketConfig, MarketsFile, QuoteInput } from "@sunshine/shared";
import { checkAffordability, type AffordabilityResult } from "./affordability.js";
import { assertClimatology, flatClimatology, type Climatology } from "./climatology.js";
import { aprBuildUp, expectedLoss, priceSystem, type AprBreakdown, type ExpectedLossBreakdown, type PriceResult } from "./finance.js";
import { sizeSystem, type SizingResult } from "./sizing.js";
import { currentSpend, loadEnergy, type LoadBreakdown, type SpendBreakdown } from "./spend.js";
import { FORMULA_VERSION } from "./version.js";

export interface QuoteContext {
  file: MarketsFile;
  /** Satellite climatology for the site. Falls back to the market's typical PSH. */
  climatology?: Climatology;
  loansInMarket?: number;
  installerScore?: number;
  /** Live FX (local per USD) from the FX oracle; defaults to the config rate. */
  fxLocalPerUsd?: number;
}

export type LadderStage = "base" | "extend_tenor" | "raise_deposit" | "shrink_system" | "drop_battery";

export interface Candidate {
  stage: LadderStage;
  kwp: number;
  batteryKwh: number;
  tenorMonths: number;
  depositShare: number;
  price: PriceResult;
  affordability: AffordabilityResult;
}

export interface Quote {
  formulaVersion: string;
  configVersion: string;
  status: "ok" | "unaffordable";
  market: QuoteInput["market"];
  currency: string;
  currencySymbol: string;
  fxLocalPerUsd: number;
  memoryRef?: string;
  input: QuoteInput;
  climatologySource: string;
  spend: SpendBreakdown;
  load: LoadBreakdown;
  /** What the borrower asked for, before any ladder step. */
  requestedSizing: SizingResult;
  expectedLoss: ExpectedLossBreakdown;
  apr: AprBreakdown;
  /** The offer: first passing candidate, or the closest one when nothing passes. */
  offer: Candidate;
  /** Plain-language list of what the ladder changed versus the request. */
  adjustments: string[];
  /** True when a battery would likely help (evening-heavy use or long outages). */
  suggestBattery: boolean;
  /** Ordered labelled values for the "Show math" work card. */
  math: Array<{ label: string; value: string }>;
  /** Deterministic summary the agent quotes verbatim (local currency first). */
  summaryText: string;
}

const round = (x: number, step: number) => Math.round(x / step) * step;

export function formatLocal(amount: number, market: MarketConfig): string {
  const n = round(amount, 100).toLocaleString("en-US", { maximumFractionDigits: 0 });
  return `${market.currencySymbol}${n}`;
}

export function formatUsd(amount: number): string {
  return `$${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const pct = (x: number, dp = 2) => `${(x * 100).toFixed(dp)}%`;

function tenorSteps(from: number, to: number): number[] {
  const out: number[] = [];
  for (let t = from; t < to; t += 6) out.push(t);
  out.push(to);
  return [...new Set(out)];
}

/** Spec §4 end to end: spend → size → price → affordability → fallback ladder. */
export function quote(input: QuoteInput, ctx: QuoteContext): Quote {
  const { file } = ctx;
  const g = file.global;
  const base = file.markets[input.market];
  if (!base) throw new Error(`unknown market ${String(input.market)}`);
  const fx = ctx.fxLocalPerUsd ?? base.fxLocalPerUsd;
  if (!(fx > 0)) throw new Error("fxLocalPerUsd must be > 0");
  const market: MarketConfig = { ...base, fxLocalPerUsd: fx };

  const climatology = ctx.climatology ?? flatClimatology(market);
  assertClimatology(climatology);

  const spend = currentSpend(input, market, g);
  const load = loadEnergy(input.loads, file);
  if (load.eLoadKwhMonth <= 0) throw new Error("at least one load with energy use is required");

  const requestedSizing = sizeSystem(load, climatology, g, {
    wantsBattery: input.wantsBattery,
    roofMaxKwp: input.roofMaxKwp,
  });
  const noBatterySizing = sizeSystem(load, climatology, g, { wantsBattery: false, roofMaxKwp: input.roofMaxKwp });
  const el = expectedLoss(climatology, g, { loansInMarket: ctx.loansInMarket, installerScore: ctx.installerScore });
  const apr = aprBuildUp(market, g, el);
  const y = requestedSizing.yKwhPerKwpMonth;

  const evaluate = (stage: LadderStage, kwp: number, batteryKwh: number, tenorMonths: number, depositShare: number): Candidate => {
    const price = priceSystem({ kwp, batteryKwh }, market, {
      apr: apr.apr,
      tenorMonths,
      depositShare,
      requestedDepositUsd: input.requestedDepositUsd,
    });
    const affordability = checkAffordability({
      spend,
      market,
      productionKwhMonth: kwp * y,
      coveredShare: batteryKwh > 0 ? 1 : load.daytimeShare,
      installmentLocal: price.installmentLocal,
    });
    return { stage, kwp, batteryKwh, tenorMonths, depositShare: price.depositShare, price, affordability };
  };

  // Build the ladder in spec order (§4.5); each stage keeps the previous stage's concessions.
  const tried: Candidate[] = [];
  const baseDeposit = market.minDepositShare;
  const maxT = market.maxTenorMonths;
  const maxD = g.maxDepositShare;
  const { kwp: kwp0, batteryKwh: batt0 } = requestedSizing;

  const attempts: Array<() => Candidate> = [];
  attempts.push(() => evaluate("base", kwp0, batt0, market.defaultTenorMonths, baseDeposit));
  for (const t of tenorSteps(market.defaultTenorMonths, maxT).slice(1)) {
    attempts.push(() => evaluate("extend_tenor", kwp0, batt0, t, baseDeposit));
  }
  for (let d = baseDeposit + 0.05; d <= maxD + 1e-9; d += 0.05) {
    const share = Math.min(maxD, round(d, 0.01));
    attempts.push(() => evaluate("raise_deposit", kwp0, batt0, maxT, share));
  }
  // A smaller system may not need the full deposit, so at each size try the smallest deposit first.
  const depositSteps: number[] = [];
  for (let d = baseDeposit; d <= maxD + 1e-9; d += 0.05) depositSteps.push(Math.min(maxD, round(d, 0.01)));
  for (let k = kwp0 - g.kwpStep; k >= g.kwpStep - 1e-9; k -= g.kwpStep) {
    const kwp = round(k, g.kwpStep);
    for (const d of depositSteps) attempts.push(() => evaluate("shrink_system", kwp, batt0, maxT, d));
  }
  if (batt0 > 0) {
    const nb0 = Math.min(noBatterySizing.kwp, kwp0);
    for (let k = nb0; k >= g.kwpStep - 1e-9; k -= g.kwpStep) {
      const kwp = round(k, g.kwpStep);
      for (const d of depositSteps) attempts.push(() => evaluate("drop_battery", kwp, 0, maxT, d));
    }
  }

  let offer: Candidate | undefined;
  for (const attempt of attempts) {
    const c = attempt();
    tried.push(c);
    if (c.affordability.passes) {
      offer = c;
      break;
    }
  }
  const status: Quote["status"] = offer ? "ok" : "unaffordable";
  if (!offer) {
    // Closest miss: smallest payment-to-cap overshoot ratio.
    offer = tried.reduce((best, c) => {
      const ratio = (x: Candidate) => x.affordability.installmentLocal / Math.max(1, x.affordability.capLocal);
      return ratio(c) < ratio(best) ? c : best;
    });
  }

  const adjustments: string[] = [];
  if (offer.tenorMonths !== market.defaultTenorMonths) adjustments.push(`term extended to ${offer.tenorMonths} months`);
  if (offer.depositShare > Math.max(baseDeposit, (input.requestedDepositUsd ?? 0) / offer.price.capexUsd) + 1e-9) {
    adjustments.push(`deposit raised to ${pct(offer.depositShare, 0)}`);
  }
  if (offer.kwp < kwp0) adjustments.push(`system reduced from ${kwp0} kWp to ${offer.kwp} kWp`);
  if (batt0 > 0 && offer.batteryKwh === 0) adjustments.push("battery removed");
  if (requestedSizing.roofCapped) adjustments.push(`system limited by roof space to ${requestedSizing.kwp} kWp`);

  const suggestBattery =
    !input.wantsBattery && (1 - load.daytimeShare > 0.4 || (input.outageHoursPerDay ?? 0) >= 4);

  const p = offer.price;
  const a = offer.affordability;
  const system = offer.batteryKwh > 0 ? `${offer.kwp} kWp solar + ${offer.batteryKwh} kWh battery` : `${offer.kwp} kWp solar`;
  const fxNote = `at ${market.currencySymbol}${fx.toLocaleString("en-US")}/$`;
  const perKwh = (x: number) => `${market.currencySymbol}${Math.round(x).toLocaleString("en-US")}/kWh`;

  const math: Quote["math"] = [
    { label: "Today's spend (C)", value: `${formatLocal(spend.c, market)}/month (grid ${formatLocal(spend.cGrid, market)} + generator ${formatLocal(spend.cGen, market)})` },
    { label: "Load (E_load)", value: `${load.eLoadKwhMonth.toFixed(0)} kWh/month, ${pct(load.daytimeShare, 0)} daytime` },
    { label: "Sun (mean PSH)", value: `${requestedSizing.meanPsh.toFixed(2)} h/day (${climatology.source})` },
    { label: "Yield (Y_kWp)", value: `${y.toFixed(1)} kWh per kWp per month (PR ${g.prDesign})` },
    { label: "System", value: system },
    { label: "Capex", value: formatUsd(p.capexUsd) },
    { label: "Deposit", value: `${formatUsd(p.depositUsd)} (${pct(p.depositShare, 0)})` },
    { label: "Principal (P)", value: formatUsd(p.principalUsd) },
    {
      label: "APR build-up",
      value: `${pct(apr.costOfFunds)} funds + ${pct(apr.servicing)} servicing + ${pct(apr.sereelFee)} fee + ${pct(apr.expectedLoss)} expected loss + ${pct(apr.fxPremium)} FX = ${pct(apr.apr)}`,
    },
    { label: "Payment (I)", value: `${formatUsd(p.installmentUsd)}/month × ${p.tenorMonths} = ${formatLocal(p.installmentLocal, market)} ${fxNote}` },
    {
      label: "Energy bought today",
      value: `${a.purchased.generatorKwhMonth.toFixed(0)} kWh generator at ${perKwh(a.purchased.generatorCostPerKwh)} + ${a.purchased.gridKwhMonth.toFixed(0)} kWh grid at ${perKwh(a.purchased.gridCostPerKwh)}`,
    },
    {
      label: "Solar replaces",
      value: `${a.displacedGeneratorKwh.toFixed(0)} kWh generator + ${a.displacedGridKwh.toFixed(0)} kWh grid${offer.batteryKwh > 0 ? "" : ` (daytime only, ${pct(a.coveredShare, 0)} of use)`} ≈ ${formatLocal(a.cDisplaced, market)}/month saved`,
    },
    {
      label: "Affordability",
      value: `payment ${formatLocal(p.installmentLocal, market)} ${a.passes ? "≤" : ">"} cap ${formatLocal(a.capLocal, market)} (${pct(market.affordabilityAlpha, 0)} of ${formatLocal(a.cDisplaced, market)} saved): ${a.passes ? "fits" : "too high"}`,
    },
    { label: "Ladder", value: offer.stage === "base" ? "no changes needed" : adjustments.join("; ") },
  ];

  const lines: string[] = [];
  lines.push(`Today you spend about ${formatLocal(spend.c, market)}/month on power.`);
  if (status === "ok") {
    lines.push(`Proposed: ${system}.`);
    lines.push(
      `Your payment: about ${formatLocal(p.installmentLocal, market)}/month (${formatUsd(p.installmentUsd)} ${fxNote}), ${p.tenorMonths} months.`,
    );
    lines.push(`We expect solar to save you about ${formatLocal(a.cDisplaced, market)}/month, so you pay less than you save.`);
    lines.push("Cloudy months cost less; sunny months make it up.");
    lines.push(`Deposit: ${formatLocal(p.depositUsd * fx, market)} (${formatUsd(p.depositUsd)}).`);
    if (adjustments.length) lines.push(`To keep it affordable: ${adjustments.join("; ")}.`);
    if (suggestBattery) lines.push("A battery could help with your evening use; ask for a quote with one.");
  } else {
    const after = Math.max(0, spend.c - a.cDisplaced);
    const short = p.installmentLocal - a.cDisplaced;
    lines.push(
      `The best system for you (${system}) would cut your power bill by about ${formatLocal(a.cDisplaced, market)}/month (to about ${formatLocal(after, market)}), but its loan payment would be about ${formatLocal(p.installmentLocal, market)}/month.`,
    );
    lines.push(
      short > 0
        ? `That leaves you about ${formatLocal(short, market)}/month worse off than today.`
        : `That saves you less than the ${pct(market.affordabilityAlpha, 0)} margin we require (payment at most ${formatLocal(a.capLocal, market)}/month).`,
    );
    lines.push(
      "We only lend when the payment is clearly below what solar saves you, so we can add you to the waitlist and let you know when prices or rates change.",
    );
  }

  return {
    formulaVersion: FORMULA_VERSION,
    configVersion: file.version,
    status,
    market: input.market,
    currency: market.currency,
    currencySymbol: market.currencySymbol,
    fxLocalPerUsd: fx,
    memoryRef: input.memoryRef,
    input,
    climatologySource: climatology.source,
    spend,
    load,
    requestedSizing,
    expectedLoss: el,
    apr,
    offer,
    adjustments,
    suggestBattery,
    math,
    summaryText: lines.join("\n"),
  };
}

