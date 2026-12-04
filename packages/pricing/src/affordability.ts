import type { MarketConfig } from "@sunshine/shared";
import type { LoadBreakdown, SpendBreakdown } from "./spend.js";

export interface AffordabilityResult {
  /** What the borrower pays per kWh today: C / E_load (local currency). */
  effectiveCostPerKwh: number;
  /** Solar kWh per month that actually replace energy they buy today. */
  displacedKwhMonth: number;
  /** Spec §4.5 C_displaced, local per month. */
  cDisplaced: number;
  /** α × C_displaced: the most the payment may be. */
  capLocal: number;
  installmentLocal: number;
  passes: boolean;
  /** capLocal − installmentLocal; negative when it fails. */
  headroomLocal: number;
}

/**
 * Spec §4.5, "never more than today": I_local ≤ α × C_displaced.
 *
 * C_displaced = min(C, displacedKwh × effectiveCostPerKwh). Displaced energy is the solar
 * output the borrower can actually use: production capped at the load solar is sized to
 * cover (daytime load, plus evening load when there is a battery). Surplus export earns
 * nothing, so it is not counted as savings.
 */
export function checkAffordability(args: {
  spend: SpendBreakdown;
  load: LoadBreakdown;
  coveredKwhMonth: number;
  productionKwhMonth: number;
  installmentLocal: number;
  market: MarketConfig;
}): AffordabilityResult {
  const { spend, load, market } = args;
  const effectiveCostPerKwh = load.eLoadKwhMonth > 0 ? spend.c / load.eLoadKwhMonth : 0;
  const displacedKwhMonth = Math.max(0, Math.min(args.productionKwhMonth, args.coveredKwhMonth));
  const cDisplaced = Math.min(spend.c, displacedKwhMonth * effectiveCostPerKwh);
  const capLocal = market.affordabilityAlpha * cDisplaced;
  const headroomLocal = capLocal - args.installmentLocal;
  return {
    effectiveCostPerKwh,
    displacedKwhMonth,
    cDisplaced,
    capLocal,
    installmentLocal: args.installmentLocal,
    passes: args.installmentLocal > 0 && headroomLocal >= 0,
    headroomLocal,
  };
}
