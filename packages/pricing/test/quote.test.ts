import { describe, expect, it } from "vitest";
import { loadMarkets, PERSONAS, type QuoteInput } from "@sunshine/shared";
import { checkAffordability, purchasedEnergy, quote } from "../src/index.js";

const file = loadMarkets();
const ctx = { file };
const lagos = PERSONAS.lagos.input;
const kigali = PERSONAS.kigali.input;

describe("§4.5 affordability check", () => {
  const market = file.markets.NG;
  // Lagos persona spend: ₦25,000 grid + ₦35,000/week petrol.
  const spend = { cGrid: 25_000, cGen: 35_000 * 4.33, c: 25_000 + 35_000 * 4.33 };

  it("infers energy bought today from spend and local prices", () => {
    const e = purchasedEnergy(spend, market);
    expect(e.gridKwhMonth).toBeCloseTo(25_000 / 209); // ≈ 120 kWh
    expect(e.generatorKwhMonth).toBeCloseTo(((35_000 * 4.33) / 1_000) * 1.5); // ≈ 227 kWh
    expect(e.generatorCostPerKwh).toBeCloseTo(1_000 / 1.5 + 40); // ≈ ₦707/kWh
  });

  it("displaces generator kWh first, then grid, and caps savings at today's spend", () => {
    const small = checkAffordability({ spend, market, productionKwhMonth: 100, coveredShare: 1, installmentLocal: 50_000 });
    expect(small.displacedGeneratorKwh).toBeCloseTo(100);
    expect(small.displacedGridKwh).toBe(0);
    expect(small.cDisplaced).toBeCloseTo(100 * (1_000 / 1.5 + 40));

    const big = checkAffordability({ spend, market, productionKwhMonth: 1_000, coveredShare: 1, installmentLocal: 50_000 });
    expect(big.displacedKwhMonth).toBeCloseTo(120 + 227, -1); // surplus export earns nothing
    expect(big.cDisplaced).toBeCloseTo(spend.c); // value exceeds spend, so capped at C
    expect(big.capLocal).toBeCloseTo(0.9 * spend.c);
  });

  it("without a battery, only the daytime share of purchased energy counts", () => {
    const a = checkAffordability({ spend, market, productionKwhMonth: 1_000, coveredShare: 0.5, installmentLocal: 50_000 });
    expect(a.displacedKwhMonth).toBeCloseTo((120 + 227) / 2, -1);
    expect(a.cDisplaced).toBeLessThan(spend.c);
  });

  it("fails when the payment exceeds α × savings", () => {
    const a = checkAffordability({ spend, market, productionKwhMonth: 100, coveredShare: 1, installmentLocal: 138_800 });
    expect(a.passes).toBe(false);
    expect(a.headroomLocal).toBeLessThan(0);
  });
});

describe("quote(): demo personas", () => {
  it("Lagos lands on 2 kWp + 5 kWh, with the deposit raised to 20% to stay under savings", () => {
    const q = quote(lagos, ctx);
    expect(q.status).toBe("ok");
    expect([q.offer.kwp, q.offer.batteryKwh]).toEqual([2, 5]);
    expect(q.offer.price.capexUsd).toBe(2_850);
    expect(q.offer.tenorMonths).toBe(36);
    expect(q.offer.stage).toBe("raise_deposit");
    expect(q.offer.depositShare).toBeCloseTo(0.2);
    expect(q.offer.affordability.installmentLocal).toBeLessThanOrEqual(q.offer.affordability.capLocal);
    expect(q.apr.apr).toBeCloseTo(0.2144); // 10 + 2 + 0.44 + 4 (EL) + 5 (FX)
    expect(q.summaryText).toMatch(/Today you spend about ₦176,600\/month/);
    expect(q.summaryText).toMatch(/2 kWp solar \+ 5 kWh battery/);
    expect(q.summaryText).toMatch(/at ₦1,500\/\$/);
    expect(q.summaryText).toMatch(/save you about ₦\d/);
  });

  it("Kigali (grid only) needs a longer term and a bigger deposit", () => {
    const q = quote(kigali, ctx);
    expect(q.status).toBe("ok");
    expect(q.offer.kwp).toBe(3);
    expect(q.offer.batteryKwh).toBe(0);
    expect(q.offer.tenorMonths).toBe(48);
    expect(q.adjustments.join()).toMatch(/term extended/);
    expect(q.offer.affordability.purchased.generatorKwhMonth).toBe(0);
  });

  it("echoes memoryRef and records formula/config versions", () => {
    const q = quote({ ...lagos, memoryRef: "mem:v3:abc" }, ctx);
    expect(q.memoryRef).toBe("mem:v3:abc");
    expect(q.formulaVersion).toMatch(/^pricing-/);
    expect(q.configVersion).toBe(file.version);
  });

  it("produces Show-math lines for every step", () => {
    const labels = quote(lagos, ctx).math.map((m) => m.label);
    for (const l of ["Today's spend (C)", "Yield (Y_kWp)", "APR build-up", "Payment (I)", "Affordability"]) {
      expect(labels).toContain(l);
    }
  });

  it("uses live FX when given", () => {
    const q = quote(lagos, { file, fxLocalPerUsd: 2_000 });
    expect(q.fxLocalPerUsd).toBe(2_000);
    expect(q.offer.price.installmentLocal).toBeCloseTo(q.offer.price.installmentUsd * 2_000);
  });
});

describe("quote(): fallback ladder order (§4.5)", () => {
  const stagesFor = (input: QuoteInput) => quote(input, ctx);

  it("raises the deposit once tenor is maxed", () => {
    // Nigeria's max tenor is already 36, so the first concession is the deposit.
    const q = stagesFor({ ...lagos, generatorFuelLocalPerWeek: 30_000 });
    expect(q.offer.stage).toBe("raise_deposit");
    expect(q.adjustments.join()).toMatch(/deposit raised/);
  });

  it("shrinks the system when the deposit is maxed", () => {
    const q = stagesFor({ ...lagos, generatorFuelLocalPerWeek: 25_000 });
    expect(q.offer.stage).toBe("shrink_system");
    expect(q.offer.kwp).toBeLessThan(2);
    expect(q.adjustments.join()).toMatch(/system reduced/);
  });

  it("drops the battery, and resets the deposit to the smallest that works", () => {
    const q = stagesFor({ ...lagos, generatorFuelLocalPerWeek: 20_000 });
    expect(q.offer.stage).toBe("drop_battery");
    expect(q.offer.batteryKwh).toBe(0);
    expect(q.offer.depositShare).toBeCloseTo(0.15);
    expect(q.adjustments.join()).toMatch(/battery removed/);
  });

  it("says so honestly when nothing fits", () => {
    const q = stagesFor({ ...lagos, gridSpendLocalPerMonth: 1_000, generatorFuelLocalPerWeek: 0 });
    expect(q.status).toBe("unaffordable");
    expect(q.summaryText).toMatch(/expect it to save you only about/);
    expect(q.summaryText).toMatch(/don't want you paying more than you save/);
    expect(q.summaryText).toMatch(/waitlist/);
  });

  it("suggests a battery for evening-heavy users who did not ask for one", () => {
    expect(stagesFor({ ...lagos, wantsBattery: false }).suggestBattery).toBe(true);
  });

  it("rejects empty load lists", () => {
    expect(() => quote({ ...lagos, loads: [] }, ctx)).toThrow(/load/);
  });
});

describe("regression: savings follow spend, not the appliance list (Telegram, 2026-12-04)", () => {
  // The household from the first live chat: Abuja, ₦25k grid + ₦35k/week petrol,
  // 16 bulbs, a fridge, 4 ACs and 2 pumps. The old engine priced solar at spend ÷ appliance
  // energy, so a long appliance list made each kWh look cheap and nothing fitted.
  const abuja: QuoteInput = {
    market: "NG",
    lat: 9.06,
    lon: 7.49,
    gridSpendLocalPerMonth: 25_000,
    generatorFuelLocalPerWeek: 35_000,
    outageHoursPerDay: 3,
    wantsBattery: true,
    loads: [
      { name: "lights", watts: 10, hoursPerDay: 6, daytimeShare: 0.2, count: 16 },
      { name: "fridge", watts: 150, hoursPerDay: 10, daytimeShare: 0.5, count: 1 },
      { name: "ac", watts: 900, hoursPerDay: 6, daytimeShare: 0.6, count: 4 },
      { name: "pump", watts: 750, hoursPerDay: 1, daytimeShare: 0.9, count: 2 },
    ],
  };

  it("gets an affordable offer", () => {
    const q = quote(abuja, ctx);
    expect(q.status).toBe("ok");
    expect(q.offer.affordability.installmentLocal).toBeLessThanOrEqual(q.offer.affordability.capLocal);
    // Valued at generator-first prices (≈ ₦707/kWh), not grid-level.
    expect(q.offer.affordability.effectiveCostPerKwh).toBeGreaterThan(500);
  });

  it("does not value a kWh lower just because the appliance list is longer", () => {
    const fewer = quote({ ...abuja, loads: abuja.loads.filter((l) => l.name !== "ac") }, ctx);
    const more = quote(abuja, ctx);
    const per = (q: typeof more) => q.offer.affordability.purchased;
    expect(per(more)).toEqual(per(fewer)); // energy bought today depends only on spend
  });
});
