import type { MarketConfig } from "@sunshine/shared";
import type { SpendBreakdown } from "./spend.js";

export interface PurchasedEnergy {
  /** kWh bought from the grid per month: grid bill ÷ tariff. */
  gridKwhMonth: number;
  /** kWh made by the generator per month: fuel litres × kWh per litre. */
  generatorKwhMonth: number;
  /** Local currency per grid kWh. */
  gridCostPerKwh: number;
  /** Local currency per generator kWh: petrol ÷ kWh/L + upkeep. */
  generatorCostPerKwh: number;
}

export interface AffordabilityResult {
  purchased: PurchasedEnergy;
  /** Share of purchased energy solar can serve: 1 with a battery, else the daytime share. */
  coveredShare: number;
  /** Solar kWh per month that replace energy they buy today. */
  displacedKwhMonth: number;
  displacedGeneratorKwh: number;
  displacedGridKwh: number;
  /** Blended value of a displaced kWh (local currency). */
  effectiveCostPerKwh: number;
  /** Spec §4.5 C_displaced: monthly spend solar removes, capped at today's spend. */
  cDisplaced: number;
  /** α × C_displaced: the most the payment may be. */
  capLocal: number;
  installmentLocal: number;
  passes: boolean;
  /** capLocal − installmentLocal; negative when it fails. */
  headroomLocal: number;
}

/**
 * Energy the borrower actually pays for today, inferred from their spend and local prices.
 * This anchors savings to money they spend, not to the appliance list, which people
 * over- or under-report.
 */
export function purchasedEnergy(spend: SpendBreakdown, market: MarketConfig): PurchasedEnergy {
  const gridCostPerKwh = market.gridTariffLocalPerKwh;
  const gridKwhMonth = gridCostPerKwh > 0 ? spend.cGrid / gridCostPerKwh : 0;
  const gen = market.generator;
  if (!gen || spend.cGen <= 0) {
    return { gridKwhMonth, generatorKwhMonth: 0, gridCostPerKwh, generatorCostPerKwh: 0 };
  }
  const fuelSpend = spend.cGen / (1 + gen.upkeepShare);
  const generatorKwhMonth = (fuelSpend / gen.petrolLocalPerLitre) * gen.kwhPerLitre;
  const generatorCostPerKwh = gen.petrolLocalPerLitre / gen.kwhPerLitre + gen.upkeepLocalPerKwh;
  return { gridKwhMonth, generatorKwhMonth, gridCostPerKwh, generatorCostPerKwh };
}

/**
 * Spec §4.5, "never more than today": I_local ≤ α × C_displaced.
 *
 * Solar can only replace energy the borrower buys during hours it can serve: daylight,
 * or all day with a battery. It displaces the most expensive source first (generator,
 * then grid), and C_displaced never exceeds today's total spend. Surplus export earns
 * nothing.
 */
export function checkAffordability(args: {
  spend: SpendBreakdown;
  market: MarketConfig;
  productionKwhMonth: number;
  /** Share of purchased energy solar can serve (1 with battery, else daytime share of load). */
  coveredShare: number;
  installmentLocal: number;
}): AffordabilityResult {
  const { spend, market } = args;
  const purchased = purchasedEnergy(spend, market);
  const coveredShare = Math.min(1, Math.max(0, args.coveredShare));
  const usableGen = purchased.generatorKwhMonth * coveredShare;
  const usableGrid = purchased.gridKwhMonth * coveredShare;
  const displacedKwhMonth = Math.max(0, Math.min(args.productionKwhMonth, usableGen + usableGrid));
  const displacedGeneratorKwh = Math.min(displacedKwhMonth, usableGen);
  const displacedGridKwh = displacedKwhMonth - displacedGeneratorKwh;
  const value = displacedGeneratorKwh * purchased.generatorCostPerKwh + displacedGridKwh * purchased.gridCostPerKwh;
  const cDisplaced = Math.min(spend.c, value);
  const capLocal = market.affordabilityAlpha * cDisplaced;
  const headroomLocal = capLocal - args.installmentLocal;
  return {
    purchased,
    coveredShare,
    displacedKwhMonth,
    displacedGeneratorKwh,
    displacedGridKwh,
    effectiveCostPerKwh: displacedKwhMonth > 0 ? value / displacedKwhMonth : 0,
    cDisplaced,
    capLocal,
    installmentLocal: args.installmentLocal,
    passes: args.installmentLocal > 0 && headroomLocal >= 0,
    headroomLocal,
  };
}
