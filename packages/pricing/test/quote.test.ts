import { describe, expect, it } from "vitest";
import { loadMarkets, PERSONAS, type QuoteInput } from "@sunshine/shared";
import { checkAffordability, quote } from "../src/index.js";

const file = loadMarkets();
const ctx = { file };
const lagos = PERSONAS.lagos.input;
const kigali = PERSONAS.kigali.input;

describe("§4.5 affordability check", () => {
  const market = file.markets.NG;
  const spend = { cGrid: 25_000, cGen: 150_000, c: 175_000 };
  const load = { eLoadKwhMonth: 200, daytimeKwhDay: 3, eveningKwhDay: 3.67, daytimeShare: 0.45 };

  it("caps displaced value at today's spend", () => {
    const a = checkAffordability({ spend, load, coveredKwhMonth: 200, productionKwhMonth: 500, installmentLocal: 138_800, market });
    expect(a.displacedKwhMonth).toBe(200); // surplus export earns nothing
    expect(a.cDisplaced).toBeCloseTo(175_000);
    expect(a.capLocal).toBeCloseTo(157_500); // spec §4.9: 0.9 × ₦175,000
    expect(a.passes).toBe(true);
  });

  it("fails when the payment exceeds α × displaced value", () => {
    const a = checkAffordability({ spend, load, coveredKwhMonth: 90, productionKwhMonth: 500, installmentLocal: 138_800, market });
    expect(a.cDisplaced).toBeCloseTo(90 * 875);
    expect(a.passes).toBe(false);
    expect(a.headroomLocal).toBeLessThan(0);
  });
});

describe("quote(): demo personas", () => {
  it("Lagos lands on 2 kWp + 5 kWh at base terms, under the cap", () => {
    const q = quote(lagos, ctx);
    expect(q.status).toBe("ok");
    expect(q.offer.stage).toBe("base");
    expect([q.offer.kwp, q.offer.batteryKwh]).toEqual([2, 5]);
    expect(q.offer.price.capexUsd).toBe(2_850);
    expect(q.offer.tenorMonths).toBe(36);
    expect(q.offer.affordability.installmentLocal).toBeLessThanOrEqual(q.offer.affordability.capLocal);
    expect(q.apr.apr).toBeCloseTo(0.2144); // 10 + 2 + 0.44 + 4 (EL) + 5 (FX)
    expect(q.summaryText).toMatch(/Today you spend about ₦176,600\/month/);
    expect(q.summaryText).toMatch(/2 kWp solar \+ 5 kWh battery/);
    expect(q.summaryText).toMatch(/at ₦1,500\/\$/);
  });

  it("Kigali is tight at 36 months, so the ladder extends the term", () => {
    const q = quote(kigali, ctx);
    expect(q.status).toBe("ok");
    expect(q.offer.kwp).toBe(3);
    expect(q.offer.batteryKwh).toBe(0);
    expect(q.offer.stage).toBe("extend_tenor");
    expect(q.offer.tenorMonths).toBeGreaterThan(36);
    expect(q.adjustments.join()).toMatch(/term extended/);
    expect(q.offer.price.depositUsd).toBe(490);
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
    const q = stagesFor({ ...lagos, generatorFuelLocalPerWeek: 26_000 });
    expect(q.status).toBe("ok");
    expect(q.offer.stage).toBe("raise_deposit");
    expect(q.adjustments.join()).toMatch(/deposit raised/);
  });

  it("drops the battery when deposit is maxed, and resets the deposit to the smallest that works", () => {
    const q = stagesFor({ ...lagos, generatorFuelLocalPerWeek: 18_000 });
    expect(q.offer.stage).toBe("drop_battery");
    expect(q.offer.batteryKwh).toBe(0);
    expect(q.offer.kwp).toBeLessThan(2);
    expect(q.offer.depositShare).toBeLessThan(0.3); // 20% here, not the 30% the earlier stage raised it to
    expect(q.adjustments.join()).toMatch(/battery removed/);
  });

  it("says so honestly when nothing fits", () => {
    const q = stagesFor({ ...lagos, gridSpendLocalPerMonth: 1_000, generatorFuelLocalPerWeek: 0 });
    expect(q.status).toBe("unaffordable");
    expect(q.summaryText).toMatch(/could not find a system/);
    expect(q.summaryText).toMatch(/waitlist/);
  });

  it("suggests a battery for evening-heavy users who did not ask for one", () => {
    const q = stagesFor({ ...lagos, wantsBattery: false });
    expect(q.suggestBattery).toBe(true);
  });

  it("rejects empty load lists", () => {
    expect(() => quote({ ...lagos, loads: [] }, ctx)).toThrow(/load/);
  });
});
