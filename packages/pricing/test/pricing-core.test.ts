import { describe, expect, it } from "vitest";
import { loadFromAppliance, loadMarkets, type QuoteInput } from "@sunshine/shared";
import {
  annuityPayment,
  aprBuildUp,
  currentSpend,
  expectedLoss,
  flatClimatology,
  loadEnergy,
  priceSystem,
  roundUpToStep,
  sizeSystem,
  yieldPerKwp,
} from "../src/index.js";

const file = loadMarkets();
const NG = file.markets.NG;
const RW = file.markets.RW;
const g = file.global;

const lagosInput: QuoteInput = {
  market: "NG",
  lat: 6.5,
  lon: 3.36,
  gridSpendLocalPerMonth: 25_000,
  generatorFuelLocalPerWeek: 35_000,
  loads: [],
  wantsBattery: true,
};

describe("§4.2 current spend", () => {
  it("Lagos: grid + generator ≈ ₦175,000/month", () => {
    const s = currentSpend(lagosInput, NG, g);
    expect(s.cGrid).toBe(25_000);
    expect(s.cGen).toBeCloseTo(35_000 * 4.33);
    expect(s.c).toBeCloseTo(176_550, 0); // spec rounds to ≈ ₦175,000
  });

  it("Rwanda ignores generator spend", () => {
    const s = currentSpend({ ...lagosInput, market: "RW", gridSpendLocalPerMonth: 120_000 }, RW, g);
    expect(s).toEqual({ cGrid: 120_000, cGen: 0, c: 120_000 });
  });

  it("rejects negative spend", () => {
    expect(() => currentSpend({ ...lagosInput, gridSpendLocalPerMonth: -1 }, NG, g)).toThrow();
  });
});

describe("§4.2 load energy", () => {
  it("sums watts × hours × count and splits day/evening", () => {
    const loads = [
      loadFromAppliance("fridge"), // 150 W × 10 h, 50% day
      loadFromAppliance("fan", { count: 2 }), // 2 × 70 W × 8 h, 60% day
    ];
    const e = loadEnergy(loads, file);
    expect(e.daytimeKwhDay + e.eveningKwhDay).toBeCloseTo(1.5 + 1.12);
    expect(e.daytimeKwhDay).toBeCloseTo(0.75 + 0.672);
    expect(e.eLoadKwhMonth).toBeCloseTo((1.5 + 1.12) * 30);
  });

  it("uses 0.5 daytime share for unknown appliances without an override", () => {
    const e = loadEnergy([{ name: "kettle", watts: 1000, hoursPerDay: 1 }], file);
    expect(e.daytimeShare).toBeCloseTo(0.5);
  });
});

describe("§4.3 sizing", () => {
  const lagosClim = flatClimatology(NG);

  it("Y_kWp = PSH × 30 × 0.78; 2 kWp in Lagos ≈ 210 kWh/month", () => {
    const y = yieldPerKwp(lagosClim, g);
    expect(y).toBeCloseTo(4.5 * 30 * 0.78);
    expect(2 * y).toBeCloseTo(210.6, 1);
  });

  it("rounds kWp up to 0.25 and caps at the roof", () => {
    expect(roundUpToStep(1.01, 0.25)).toBe(1.25);
    expect(roundUpToStep(2, 0.25)).toBe(2);
    const big = loadEnergy([loadFromAppliance("ac", { count: 3 })], file);
    const s = sizeSystem(big, lagosClim, g, { wantsBattery: false, roofMaxKwp: 2 }); // needs ~2.77 kWp
    expect(s.kwp).toBe(2);
    expect(s.roofCapped).toBe(true);
  });

  it("battery covers evening load: kWh/day × 1.2 / 0.9, and solar grows to charge it", () => {
    const load = { eLoadKwhMonth: 180, daytimeKwhDay: 3, eveningKwhDay: 3, daytimeShare: 0.5 };
    const without = sizeSystem(load, lagosClim, g, { wantsBattery: false });
    const withBatt = sizeSystem(load, lagosClim, g, { wantsBattery: true });
    expect(without.batteryKwh).toBe(0);
    expect(withBatt.batteryKwh).toBe(4); // 3 × 1.2 / 0.9 = 4.0
    expect(withBatt.kwp).toBeGreaterThan(without.kwp);
  });
});

describe("§4.4 expected loss and APR", () => {
  it("flat climatology has no variability penalty; new market adds 1%", () => {
    const el = expectedLoss(flatClimatology(NG), g, { loansInMarket: 0 });
    expect(el.variabilityPenalty).toBe(0);
    expect(el.newMarketPenalty).toBe(0.01);
    expect(el.total).toBeCloseTo(0.04);
  });

  it("variability penalty = CV × 5%; installer bonus up to 1%", () => {
    const clim = { monthlyPsh: [4, 6, 4, 6, 4, 6, 4, 6, 4, 6, 4, 6], source: "test" }; // CV = 0.2
    const el = expectedLoss(clim, g, { loansInMarket: 25, installerScore: 1 });
    expect(el.variabilityPenalty).toBeCloseTo(0.01);
    expect(el.newMarketPenalty).toBe(0);
    expect(el.installerBonus).toBeCloseTo(0.01);
    expect(el.total).toBeCloseTo(0.03);
  });

  it("APR = 10% + 2% + 0.44% + EL + FX premium", () => {
    const ng = aprBuildUp(NG, g, expectedLoss(flatClimatology(NG), g));
    expect(ng.apr).toBeCloseTo(0.10 + 0.02 + 0.0044 + 0.04 + 0.05); // 22.44%, spec rounds to 22%
    const rw = aprBuildUp(RW, g, expectedLoss(flatClimatology(RW), g));
    expect(rw.apr).toBeCloseTo(0.10 + 0.02 + 0.0044 + 0.04 + 0.02); // 18.44%, spec rounds to 18%
  });
});

describe("§4.4 annuity", () => {
  it("handles zero principal and zero rate", () => {
    expect(annuityPayment(0, 0.2, 36)).toBe(0);
    expect(annuityPayment(1200, 0, 12)).toBe(100);
  });

  it("rejects bad tenor", () => {
    expect(() => annuityPayment(100, 0.1, 0)).toThrow();
    expect(() => annuityPayment(100, 0.1, 1.5)).toThrow();
  });
});

describe("§4.9 worked examples", () => {
  it("Lagos household: 2 kWp + 5 kWh, 15% deposit, 22% APR, 36 months → I ≈ $92.5 ≈ ₦138,800", () => {
    const p = priceSystem({ kwp: 2, batteryKwh: 5 }, NG, { apr: 0.22, tenorMonths: 36, depositShare: 0.15 });
    expect(p.capexUsd).toBe(2_850);
    expect(p.depositUsd).toBeCloseTo(427.5);
    expect(p.principalUsd).toBeCloseTo(2_422.5);
    expect(p.installmentUsd).toBeCloseTo(92.5, 0);
    expect(Math.abs(p.installmentLocal - 138_800)).toBeLessThan(200);
  });

  it("Kigali shop: 3 kWp, no battery, 20% deposit, 18% APR, 36 months → I ≈ $70.9 ≈ RWF 102,800", () => {
    const p = priceSystem({ kwp: 3, batteryKwh: 0 }, RW, { apr: 0.18, tenorMonths: 36, depositShare: 0.2 });
    expect(p.capexUsd).toBe(2_450);
    expect(p.depositUsd).toBeCloseTo(490);
    expect(p.principalUsd).toBeCloseTo(1_960);
    expect(p.installmentUsd).toBeCloseTo(70.9, 1);
    expect(Math.abs(p.installmentLocal - 102_800)).toBeLessThan(200);
  });

  it("deposit is never below the market minimum, and a larger requested deposit wins", () => {
    const low = priceSystem({ kwp: 2, batteryKwh: 0 }, NG, { apr: 0.22, tenorMonths: 36, depositShare: 0.05 });
    expect(low.depositShare).toBeCloseTo(0.15);
    const high = priceSystem({ kwp: 2, batteryKwh: 0 }, NG, { apr: 0.22, tenorMonths: 36, requestedDepositUsd: 800 });
    expect(high.depositUsd).toBe(800);
  });
});
