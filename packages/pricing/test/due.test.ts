import { describe, expect, it } from "vitest";
import { loadMarkets } from "@sunshine/shared";
import { checkWeatherIndex, dueForEpoch, paymentSchedule, type DueInputs } from "../src/index.js";

const cfg = loadMarkets().global.weatherFlex;
const I = 100; // round instalment so the expectations read easily
const term = (over: Partial<DueInputs>): DueInputs => ({
  installmentUsd: I,
  tenorMonths: 24,
  monthlyRate: 0,
  epoch: 1,
  weatherBalanceUsd: 0,
  W: 1,
  ...over,
});

/** Small seeded PRNG (mulberry32) so a failing case can be replayed from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("spec §4.6 rules", () => {
  it("demo: a cloudy month W 0.70 → payment 80% of I, shortfall into the weather balance", () => {
    const r = dueForEpoch(term({ W: 0.7 }), cfg);
    expect(r.dueUsd).toBe(80);
    expect(r.weatherBalanceAfterUsd).toBe(20);
    expect(r.rule).toMatch(/floored at 80%/);
  });

  it("a mildly cloudy month pays W × I", () => {
    const r = dueForEpoch(term({ W: 0.9 }), cfg);
    expect(r.dueUsd).toBe(90);
    expect(r.weatherBalanceAfterUsd).toBe(10);
  });

  it("a sunny month catches up at most I × (W − 1), and only what's owed", () => {
    expect(dueForEpoch(term({ W: 1.1, weatherBalanceUsd: 50 }), cfg)).toMatchObject({ dueUsd: 110, catchUpUsd: 10, weatherBalanceAfterUsd: 40 });
    expect(dueForEpoch(term({ W: 1.5, weatherBalanceUsd: 20 }), cfg)).toMatchObject({ dueUsd: 120, catchUpUsd: 20, weatherBalanceAfterUsd: 0 });
    expect(dueForEpoch(term({ W: 1.5 }), cfg)).toMatchObject({ dueUsd: 100, catchUpUsd: 0 });
  });

  it("the balance accrues interest at the loan's monthly rate", () => {
    const r = dueForEpoch(term({ W: 1, weatherBalanceUsd: 100, monthlyRate: 0.015 }), cfg);
    expect(r.interestUsd).toBe(1.5);
    expect(r.weatherBalanceAfterUsd).toBe(101.5);
    expect(r.dueUsd).toBe(100);
  });

  it("relief stops at the 2 × I cap; interest over the cap is paid now", () => {
    const nearCap = dueForEpoch(term({ W: 0.5, weatherBalanceUsd: 190 }), cfg);
    expect(nearCap).toMatchObject({ reliefUsd: 10, dueUsd: 90, weatherBalanceAfterUsd: 200 });
    expect(nearCap.rule).toMatch(/cap/);

    const atCap = dueForEpoch(term({ W: 0.5, weatherBalanceUsd: 200, monthlyRate: 0.01 }), cfg);
    expect(atCap).toMatchObject({ reliefUsd: 0, overCapUsd: 2, dueUsd: 102, weatherBalanceAfterUsd: 200 });
  });

  it("a silent meter suspends the flex: the fixed instalment, whatever W says", () => {
    const r = dueForEpoch(term({ W: 0.4, flexSuspended: true, weatherBalanceUsd: 30 }), cfg);
    expect(r).toMatchObject({ dueUsd: 100, reliefUsd: 0, catchUpUsd: 0, weatherBalanceAfterUsd: 30 });
  });

  it("after the tenor the balance is paid off in at most 3 equal extension months", () => {
    const at = (epoch: number, b: number) => dueForEpoch(term({ epoch, weatherBalanceUsd: b, W: undefined }), cfg);
    const m1 = at(25, 60);
    expect(m1).toMatchObject({ phase: "extension", dueUsd: 20, weatherBalanceAfterUsd: 40 });
    const m2 = at(26, 40);
    expect(m2).toMatchObject({ dueUsd: 20, weatherBalanceAfterUsd: 20 });
    const m3 = at(27, 20);
    expect(m3).toMatchObject({ dueUsd: 20, weatherBalanceAfterUsd: 0 });
    expect(at(28, 0)).toMatchObject({ phase: "done", dueUsd: 0 });
  });

  it("rejects W outside [0.3, 1.6], a missing W in the tenor, and bad inputs", () => {
    for (const W of [0.29, 1.61, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => dueForEpoch(term({ W }), cfg)).toThrow(RangeError);
    }
    expect(() => checkWeatherIndex(0.3, cfg)).not.toThrow();
    expect(() => checkWeatherIndex(1.6, cfg)).not.toThrow();
    expect(() => dueForEpoch(term({ W: undefined }), cfg)).toThrow(/W is required/);
    expect(() => dueForEpoch(term({ weatherBalanceUsd: -1 }), cfg)).toThrow(RangeError);
    expect(() => dueForEpoch(term({ epoch: 0 }), cfg)).toThrow(RangeError);
  });
});

describe("properties over random weather, W ∈ [0.3, 1.6]", () => {
  const RUNS = 400;
  const eps = 1e-5;

  function randomLoan(seed: number) {
    const rand = rng(seed);
    const tenorMonths = 6 + Math.floor(rand() * 55); // 6..60
    const installmentUsd = Math.round((20 + rand() * 480) * 100) / 100;
    const monthlyRate = rand() * 0.025; // up to 30% APR
    const weather = Array.from({ length: tenorMonths }, () => {
      const x = rand();
      if (x < 0.05) return null; // meter silent
      if (x < 0.15) return x < 0.1 ? cfg.wMin : cfg.wMax; // the bounds themselves
      return cfg.wMin + rand() * (cfg.wMax - cfg.wMin);
    });
    return { tenorMonths, installmentUsd, monthlyRate, weather };
  }

  it("the balance stays within [0, 2 × I] and payments are never negative", () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const loan = randomLoan(seed);
      const s = paymentSchedule(loan, cfg);
      for (const r of s.rows) {
        const ctx = `seed ${seed} epoch ${r.epoch}`;
        expect(r.weatherBalanceAfterUsd, ctx).toBeGreaterThanOrEqual(0);
        expect(r.weatherBalanceAfterUsd, ctx).toBeLessThanOrEqual(r.weatherBalanceCapUsd + eps);
        expect(r.dueUsd, ctx).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it("a cloudy month never takes the payment below 80% of I; a sunny one never above W × I plus over-cap interest", () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const loan = randomLoan(seed);
      for (const r of paymentSchedule(loan, cfg).rows) {
        if (r.phase !== "term" || r.W === null) continue;
        const ctx = `seed ${seed} epoch ${r.epoch} W ${r.W}`;
        expect(r.dueUsd, ctx).toBeGreaterThanOrEqual(loan.installmentUsd * cfg.floor - eps);
        expect(r.dueUsd, ctx).toBeLessThanOrEqual(loan.installmentUsd * Math.max(1, r.W) + r.overCapUsd + eps);
      }
    }
  });

  it("nothing is lost: total paid = n × I + interest on the balance, cleared within the 3-month extension", () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const loan = randomLoan(seed);
      const s = paymentSchedule(loan, cfg);
      const ctx = `seed ${seed}`;
      expect(s.finalWeatherBalanceUsd, ctx).toBe(0);
      expect(s.extensionMonthsUsed, ctx).toBeLessThanOrEqual(cfg.maxExtensionMonths);
      const expected = loan.tenorMonths * loan.installmentUsd + s.totalInterestUsd;
      expect(Math.abs(s.totalDueUsd - expected), ctx).toBeLessThan(1e-4 * s.rows.length);
    }
  });

  it("more sun never lowers the payment (same month, same balance)", () => {
    const rand = rng(7);
    for (let i = 0; i < RUNS; i++) {
      const b = rand() * 2 * I;
      const w1 = cfg.wMin + rand() * (cfg.wMax - cfg.wMin);
      const w2 = Math.min(cfg.wMax, w1 + rand() * 0.5);
      const d1 = dueForEpoch(term({ W: w1, weatherBalanceUsd: b, monthlyRate: 0.01 }), cfg).dueUsd;
      const d2 = dueForEpoch(term({ W: w2, weatherBalanceUsd: b, monthlyRate: 0.01 }), cfg).dueUsd;
      expect(d2, `W ${w1} → ${w2}, balance ${b}`).toBeGreaterThanOrEqual(d1 - eps);
    }
  });

  it("always-typical weather is the plain annuity: every payment is exactly I", () => {
    const s = paymentSchedule({ installmentUsd: 138.8, tenorMonths: 24, monthlyRate: 0.0137, weather: Array(24).fill(1) }, cfg);
    expect(s.rows.filter((r) => r.phase === "term").every((r) => r.dueUsd === 138.8)).toBe(true);
    expect(s.totalDueUsd).toBeCloseTo(24 * 138.8, 6);
  });
});
