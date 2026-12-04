import type { GlobalConfig, MarketConfig } from "@sunshine/shared";
import type { Climatology } from "./climatology.js";
import { mean, std } from "./climatology.js";

export interface ExpectedLossInputs {
  /** Performing loans already in this market (new-market penalty applies below the threshold). */
  loansInMarket?: number;
  /** Installer quality score in [0, 1]; scales the bonus up to installerBonusMax. */
  installerScore?: number;
}

export interface ExpectedLossBreakdown {
  base: number;
  variabilityPenalty: number;
  newMarketPenalty: number;
  installerBonus: number;
  total: number;
}

/** Spec §4.4 EL_site. */
export function expectedLoss(
  climatology: Climatology,
  global: GlobalConfig,
  inputs: ExpectedLossInputs = {},
): ExpectedLossBreakdown {
  const el = global.expectedLoss;
  const cv = std(climatology.monthlyPsh) / mean(climatology.monthlyPsh);
  const variabilityPenalty = cv * el.variabilityFactor;
  const newMarketPenalty = (inputs.loansInMarket ?? 0) < el.newMarketLoanThreshold ? el.newMarketPenalty : 0;
  const score = Math.min(1, Math.max(0, inputs.installerScore ?? 0));
  const installerBonus = score * el.installerBonusMax;
  const total = Math.max(0, el.base + variabilityPenalty + newMarketPenalty - installerBonus);
  return { base: el.base, variabilityPenalty, newMarketPenalty, installerBonus, total };
}

export interface AprBreakdown {
  costOfFunds: number;
  servicing: number;
  sereelFee: number;
  expectedLoss: number;
  fxPremium: number;
  apr: number;
}

/** Spec §4.4 APR build-up. */
export function aprBuildUp(market: MarketConfig, global: GlobalConfig, el: ExpectedLossBreakdown): AprBreakdown {
  const parts = {
    costOfFunds: global.costOfFunds,
    servicing: global.servicing,
    sereelFee: global.sereelFee,
    expectedLoss: el.total,
    fxPremium: market.fxPremium,
  };
  const apr = parts.costOfFunds + parts.servicing + parts.sereelFee + parts.expectedLoss + parts.fxPremium;
  return { ...parts, apr };
}

/** Level monthly instalment: I = P·r / (1 − (1 + r)^−n), r = APR/12. */
export function annuityPayment(principal: number, apr: number, months: number): number {
  if (principal < 0) throw new Error("principal must be >= 0");
  if (!Number.isInteger(months) || months <= 0) throw new Error("months must be a positive integer");
  if (principal === 0) return 0;
  const r = apr / 12;
  if (r === 0) return principal / months;
  return (principal * r) / (1 - (1 + r) ** -months);
}

export interface SystemSpec {
  kwp: number;
  batteryKwh: number;
}

export interface PriceTerms {
  apr: number;
  tenorMonths: number;
  /** Deposit as a share of capex. Raised to the market minimum if lower. */
  depositShare?: number;
  /** Deposit the borrower offers, USD. The larger of this and the share-based deposit wins. */
  requestedDepositUsd?: number;
}

export interface PriceResult {
  capexUsd: number;
  depositUsd: number;
  depositShare: number;
  principalUsd: number;
  apr: number;
  monthlyRate: number;
  tenorMonths: number;
  installmentUsd: number;
  installmentLocal: number;
  fxLocalPerUsd: number;
}

/** Spec §4.4: capex, deposit, principal and instalment for a given system and terms. */
export function priceSystem(system: SystemSpec, market: MarketConfig, terms: PriceTerms): PriceResult {
  if (system.kwp < 0 || system.batteryKwh < 0) throw new Error("system size must be >= 0");
  const capexUsd =
    system.kwp * market.costPerKwpUsd + system.batteryKwh * market.costPerKwhBatteryUsd + market.installFlatUsd;
  const share = Math.max(market.minDepositShare, terms.depositShare ?? 0);
  const depositUsd = Math.min(capexUsd, Math.max(share * capexUsd, terms.requestedDepositUsd ?? 0));
  const principalUsd = capexUsd - depositUsd;
  const installmentUsd = annuityPayment(principalUsd, terms.apr, terms.tenorMonths);
  return {
    capexUsd,
    depositUsd,
    depositShare: depositUsd / capexUsd,
    principalUsd,
    apr: terms.apr,
    monthlyRate: terms.apr / 12,
    tenorMonths: terms.tenorMonths,
    installmentUsd,
    installmentLocal: installmentUsd * market.fxLocalPerUsd,
    fxLocalPerUsd: market.fxLocalPerUsd,
  };
}
