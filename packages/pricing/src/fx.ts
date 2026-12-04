/**
 * Spec §4.8: FX protection. Loans settle in USD; the borrower pays in local currency, and the
 * local rate they're charged rises at most quarterlyRiseCap (10%) per quarter. The gap is paid
 * from the FX reserve (funded by the FX premium); if the reserve runs dry, the tenor is
 * extended rather than raising the local payment.
 */

/** Local-per-USD after a devaluation: −0.25 means the local currency lost 25% of its value. */
export function devaluedFx(fxLocalPerUsd: number, change: number): number {
  if (!(change > -1)) throw new RangeError("change must be > -1");
  return fxLocalPerUsd / (1 + change);
}

export interface FxPaymentInputs {
  dueUsd: number;
  /** Market rate now, local per USD. */
  fxLocalPerUsd: number;
  /** Rate locked at the start of this quarter (local per USD); the first quarter uses the market rate. */
  anchorLocalPerUsd: number;
  fxReserveUsd: number;
  quarterlyRiseCap: number;
}

export interface FxPayment {
  /** What the borrower pays, local currency. */
  dueLocal: number;
  /** Rate they're charged: min(market, anchor × (1 + cap)). */
  chargedLocalPerUsd: number;
  uncappedLocal: number;
  capped: boolean;
  /** USD the local payment doesn't cover at today's market rate. */
  gapUsd: number;
  fromReserveUsd: number;
  /** Gap the reserve couldn't cover: added to the end of the loan (tenor extension). */
  extendUsd: number;
  fxReserveAfterUsd: number;
  rule: string;
}

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const r2 = (x: number) => Math.round(x * 100) / 100;

export function fxLocalPayment(inp: FxPaymentInputs): FxPayment {
  const { dueUsd, fxLocalPerUsd: fx, anchorLocalPerUsd: anchor, fxReserveUsd: reserve, quarterlyRiseCap } = inp;
  for (const [k, v] of Object.entries({ dueUsd, fx, anchor, reserve })) {
    if (!(Number.isFinite(v) && v >= 0)) throw new RangeError(`${k} must be a number >= 0`);
  }
  if (fx === 0 || anchor === 0) throw new RangeError("FX rates must be > 0");

  const capRate = anchor * (1 + quarterlyRiseCap);
  const charged = Math.min(fx, capRate);
  const capped = fx > capRate;
  const dueLocal = r2(dueUsd * charged);
  const gapUsd = capped ? r6(dueUsd - dueUsd * (charged / fx)) : 0;
  const fromReserveUsd = r6(Math.min(gapUsd, reserve));
  const extendUsd = r6(gapUsd - fromReserveUsd);
  return {
    dueLocal,
    chargedLocalPerUsd: r6(charged),
    uncappedLocal: r2(dueUsd * fx),
    capped,
    gapUsd,
    fromReserveUsd,
    extendUsd,
    fxReserveAfterUsd: r6(reserve - fromReserveUsd),
    rule: !capped
      ? "local payment at the market rate (within the quarterly cap)"
      : `local payment capped at +${Math.round(quarterlyRiseCap * 100)}% on the quarter; ` +
        (extendUsd > 0
          ? `the FX reserve covered ${fromReserveUsd.toFixed(2)} USD and ${extendUsd.toFixed(2)} USD moves to a tenor extension`
          : `the FX reserve covers the ${gapUsd.toFixed(2)} USD gap`),
  };
}

/** The anchor for the next epoch: re-locked to the rate charged at each quarter boundary. */
export function nextFxAnchor(epoch: number, epochsPerQuarter: number, anchor: number, charged: number): number {
  return epoch % epochsPerQuarter === 0 ? charged : anchor;
}
