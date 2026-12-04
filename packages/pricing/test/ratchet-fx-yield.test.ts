import { describe, expect, it } from "vitest";
import { loadMarkets, PERSONAS } from "@sunshine/shared";
import {
  NO_RATCHET,
  aprWithRatchet,
  describeReview,
  devaluedFx,
  epochFlags,
  fxLocalPayment,
  isReviewEpoch,
  nextFxAnchor,
  projectedSeniorYield,
  quote,
  realisedYield,
  reviewRate,
  type EpochPerformance,
} from "../src/index.js";

const file = loadMarkets();
const g = file.global;
const rc = g.ratchet;
const APR = 0.2;

const ep = (epoch: number, over: Partial<EpochPerformance> = {}): EpochPerformance => ({
  epoch,
  pr: 0.82,
  scr: 0.6,
  W: 1,
  daysLate: 0,
  ...over,
});
const window = (over: Partial<EpochPerformance> = {}) => [1, 2, 3].map((e) => ep(e, over));

describe("§4.7 rate ratchet", () => {
  it("reviews every 3 epochs in the demo, every 12 in production", () => {
    expect([1, 2, 3, 6].map((e) => isReviewEpoch(e, rc))).toEqual([false, false, true, true]);
    expect(isReviewEpoch(3, rc, false)).toBe(false);
    expect(isReviewEpoch(12, rc, false)).toBe(true);
  });

  it("good PR and on-time payments: −0.50%; adding high self-consumption: another −0.25%", () => {
    const r = reviewRate(APR, NO_RATCHET, window(), rc);
    expect(r.aprAfter).toBeCloseTo(0.195, 6);
    const both = reviewRate(APR, NO_RATCHET, window({ scr: 0.75 }), rc);
    expect(both.aprAfter).toBeCloseTo(0.1925, 6);
    expect(describeReview(both)).toMatch(/-0\.50%: PR 0\.82.*-0\.25%: self-consumption 75%.*20\.00% → 19\.25%/);
  });

  it("a payment 8+ days late blocks the PR discount", () => {
    const w = window();
    w[1]!.daysLate = 10;
    expect(reviewRate(APR, NO_RATCHET, w, rc).aprAfter).toBe(APR);
  });

  it("discounts stop at the 1% cap", () => {
    let s = NO_RATCHET;
    for (let i = 0; i < 6; i++) s = reviewRate(APR, s, window({ scr: 0.8 }), rc).state;
    expect(aprWithRatchet(APR, s)).toBeCloseTo(0.19, 6);
  });

  it("PR below 0.70 for 3 epochs in a row: +0.50% until cured; a warranty fault doesn't count", () => {
    const poor = reviewRate(APR, NO_RATCHET, window({ pr: 0.6 }), rc);
    expect(poor.aprAfter).toBeCloseTo(0.205, 6);
    expect(reviewRate(APR, NO_RATCHET, window({ pr: 0.6, warrantyCause: true }), rc).aprAfter).toBe(APR);

    const cured = reviewRate(APR, poor.state, window({ pr: 0.75 }), rc);
    expect(cured.aprAfter).toBe(APR);
    expect(cured.changes[0]!.rule).toMatch(/cured/);
  });

  it("over 30 days late: +0.50%; all penalties together stop at +1.0%", () => {
    const late = window({ pr: 0.6 });
    late[2]!.daysLate = 45;
    const r1 = reviewRate(APR, NO_RATCHET, late, rc);
    expect(r1.aprAfter).toBeCloseTo(0.21, 6);
    const r2 = reviewRate(APR, r1.state, late, rc);
    expect(r2.aprAfter).toBeCloseTo(0.21, 6);
    expect(r2.changes).toHaveLength(0);
  });

  it("poor PR in a sunny month raises a maintenance ticket; a silent meter suspends the weather flex", () => {
    expect(epochFlags(ep(1, { pr: 0.5, W: 1.1 }), rc)).toEqual({ maintenanceTicket: true, flexSuspended: false });
    expect(epochFlags(ep(1, { pr: 0.5, W: 0.7 }), rc).maintenanceTicket).toBe(false);
    expect(epochFlags(ep(1, { meterSilentDays: 8 }), rc).flexSuspended).toBe(true);
  });
});

describe("§4.8 FX cap", () => {
  const NG = file.markets.NG;
  const cap = g.fx.quarterlyRiseCap;

  it("demo: naira −25% → local payment up only 10%, the reserve covers the rest", () => {
    const fx = devaluedFx(NG.fxLocalPerUsd, NG.devaluationScenario);
    expect(fx).toBeCloseTo(2000, 6); // 1500 / 0.75
    const p = fxLocalPayment({ dueUsd: 100, fxLocalPerUsd: fx, anchorLocalPerUsd: 1500, fxReserveUsd: 500, quarterlyRiseCap: cap });
    expect(p.uncappedLocal).toBe(200_000);
    expect(p.dueLocal).toBe(165_000);
    expect(p.capped).toBe(true);
    expect(p.gapUsd).toBeCloseTo(17.5, 6); // 100 − 165,000 / 2000
    expect(p).toMatchObject({ fromReserveUsd: 17.5, extendUsd: 0, fxReserveAfterUsd: 482.5 });
  });

  it("an empty reserve extends the tenor instead of raising the payment", () => {
    const p = fxLocalPayment({ dueUsd: 100, fxLocalPerUsd: 2000, anchorLocalPerUsd: 1500, fxReserveUsd: 5, quarterlyRiseCap: cap });
    expect(p.dueLocal).toBe(165_000);
    expect(p).toMatchObject({ fromReserveUsd: 5, extendUsd: 12.5, fxReserveAfterUsd: 0 });
    expect(p.rule).toMatch(/tenor extension/);
  });

  it("within the cap, or when the local currency strengthens, the market rate applies", () => {
    expect(fxLocalPayment({ dueUsd: 100, fxLocalPerUsd: 1600, anchorLocalPerUsd: 1500, fxReserveUsd: 0, quarterlyRiseCap: cap })).toMatchObject({
      dueLocal: 160_000,
      capped: false,
      gapUsd: 0,
    });
    expect(fxLocalPayment({ dueUsd: 100, fxLocalPerUsd: 1400, anchorLocalPerUsd: 1500, fxReserveUsd: 0, quarterlyRiseCap: cap }).dueLocal).toBe(140_000);
  });

  it("the anchor re-locks at each quarter boundary, so the next quarter can rise another 10%", () => {
    expect(nextFxAnchor(2, 3, 1500, 1650)).toBe(1500);
    expect(nextFxAnchor(3, 3, 1500, 1650)).toBe(1650);
  });
});

describe("§4.10 investor yield", () => {
  it("projects senior yield for the Lagos and Kigali demo loans, near the spec's ~11%", () => {
    const loans = [quote(PERSONAS.lagos.input, { file }), quote(PERSONAS.kigali.input, { file })].map((q) => ({
      principalUsd: q.offer.price.principalUsd,
      apr: q.apr.apr,
      expectedLoss: q.expectedLoss.total,
      fxPremium: q.apr.fxPremium,
    }));
    const y = projectedSeniorYield(loans, g);
    expect(y.projected).toBeGreaterThan(0.08);
    expect(y.projected).toBeLessThan(0.14);
    expect(y.projected).toBeCloseTo(y.grossYield - y.servicing - y.sereelFee - y.fxReserveDrag - y.liquidityDrag, 9);
    expect(y.assumptions.join(" ")).toMatch(/expected loss.*liquid USDC.*FX premium/s);
  });

  it("an empty pool projects nothing", () => {
    expect(projectedSeniorYield([], g).projected).toBe(0);
  });

  it("realised yield stays 'projected' until 3 epochs, then is an EWMA with α 0.3", () => {
    expect(realisedYield([0.1, 0.12], g)).toEqual({ value: null, epochs: 2, label: "projected" });
    const r = realisedYield([0.1, 0.12, 0.08], g);
    expect(r.label).toBe("realised");
    expect(r.value).toBeCloseTo(0.3 * 0.08 + 0.7 * (0.3 * 0.12 + 0.7 * 0.1), 9);
  });
});
