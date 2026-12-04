import type { GlobalConfig } from "@sunshine/shared";

/**
 * Spec §4.10: the investor yield quote.
 *
 *   projectedSeniorYield = Σ w_i × r_i × (1 − EL_i) − servicing − sereelFee − reserveDrag
 *
 * reserveDrag has two parts here: the FX premium inside each loan's APR (it funds the FX
 * reserve, so investors don't earn it) and the liquid senior reserve (§6.3, 10% held as USDC).
 * Always labelled "projected" until realisedAfterEpochs of history exist.
 */

export interface PoolLoan {
  principalUsd: number;
  apr: number;
  expectedLoss: number;
  fxPremium: number;
}

export interface ProjectedYield {
  loans: number;
  principalUsd: number;
  /** Σ w × APR × (1 − EL). */
  grossYield: number;
  servicing: number;
  sereelFee: number;
  fxReserveDrag: number;
  liquidityDrag: number;
  projected: number;
  /** Shown next to the number, as the spec requires. */
  assumptions: string[];
}

export function projectedSeniorYield(loans: PoolLoan[], g: GlobalConfig): ProjectedYield {
  const principal = loans.reduce((s, l) => s + l.principalUsd, 0);
  const w = (l: PoolLoan) => (principal > 0 ? l.principalUsd / principal : 0);
  const gross = loans.reduce((s, l) => s + w(l) * l.apr * (1 - l.expectedLoss), 0);
  const fxDrag = loans.reduce((s, l) => s + w(l) * l.fxPremium, 0);
  const beforeLiquidity = loans.length ? gross - g.servicing - g.sereelFee - fxDrag : 0;
  const liquidityDrag = Math.max(0, beforeLiquidity) * g.pool.liquidReserveShare;
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const avgEl = loans.reduce((s, l) => s + w(l) * l.expectedLoss, 0);
  return {
    loans: loans.length,
    principalUsd: principal,
    grossYield: gross,
    servicing: loans.length ? g.servicing : 0,
    sereelFee: loans.length ? g.sereelFee : 0,
    fxReserveDrag: fxDrag,
    liquidityDrag,
    projected: beforeLiquidity - liquidityDrag,
    assumptions: [
      `expected loss ${pct(avgEl)} (weighted; junior tranche takes first losses)`,
      `design PR ${g.prDesign}; payments flex with weather but the balance is caught up within the loan`,
      `${pct(g.pool.liquidReserveShare)} of senior assets held as liquid USDC`,
      `FX premium (${pct(fxDrag)} weighted) funds the FX reserve, not investors`,
    ],
  };
}

export interface RealisedYield {
  /** EWMA of annualised epoch returns, or null until there's enough history. */
  value: number | null;
  epochs: number;
  label: "projected" | "realised";
}

/** Spec §4.10: EWMA (α = 0.3) of annualised epoch returns, only once ≥ 3 epochs exist. */
export function realisedYield(epochReturnsAnnualised: number[], g: GlobalConfig): RealisedYield {
  const n = epochReturnsAnnualised.length;
  if (n < g.pool.realisedAfterEpochs) return { value: null, epochs: n, label: "projected" };
  const a = g.pool.ewmaAlpha;
  let ewma = epochReturnsAnnualised[0]!;
  for (const r of epochReturnsAnnualised.slice(1)) ewma = a * r + (1 - a) * ewma;
  return { value: ewma, epochs: n, label: "realised" };
}
