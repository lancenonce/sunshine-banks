import { describe, expect, it } from "vitest";
import { findCity, loadFromAppliance, loadMarkets, marketConfig, validateMarkets, epochSeconds } from "../src/index.js";

describe("markets config", () => {
  it("loads and validates the repo config", () => {
    const f = loadMarkets();
    expect(f.markets.RW.currency).toBe("RWF");
    expect(f.markets.NG.currency).toBe("NGN");
  });

  it("matches spec §3 demo defaults", () => {
    const rw = marketConfig("RW");
    const ng = marketConfig("NG");
    expect([rw.fxLocalPerUsd, ng.fxLocalPerUsd]).toEqual([1450, 1500]);
    expect([rw.costPerKwpUsd, ng.costPerKwpUsd]).toEqual([700, 650]);
    expect([rw.costPerKwhBatteryUsd, ng.costPerKwhBatteryUsd]).toEqual([260, 250]);
    expect([rw.installFlatUsd, ng.installFlatUsd]).toEqual([350, 300]);
    expect([rw.maxTenorMonths, ng.maxTenorMonths]).toEqual([48, 36]);
    expect([rw.fxPremium, ng.fxPremium]).toEqual([0.02, 0.05]);
    expect(rw.generator).toBeNull();
    expect(ng.generator?.kwhPerLitre).toBe(1.5);
  });

  it("finds cities case- and space-insensitively", () => {
    expect(findCity("Port Harcourt")?.market).toBe("NG");
    expect(findCity("  KIGALI ")?.lat).toBeCloseTo(-1.95);
    expect(findCity("Nairobi")).toBeUndefined();
  });

  it("builds loads from appliance defaults with overrides", () => {
    expect(loadFromAppliance("fan", { count: 2 })).toMatchObject({ watts: 70, count: 2 });
    expect(() => loadFromAppliance("jacuzzi")).toThrow(/Unknown appliance/);
  });

  it("rejects malformed config with a useful path", () => {
    const bad = structuredClone(loadMarkets()) as any;
    bad.markets.NG.fxLocalPerUsd = "1500";
    expect(() => validateMarkets(bad)).toThrow(/markets\.NG\.fxLocalPerUsd/);
  });

  it("compresses one billing month to 60 s in demo mode", () => {
    const file = loadMarkets();
    expect(epochSeconds(file)).toBe(60);
    expect(epochSeconds(file, { demo: false })).toBe(30 * 24 * 3600);
    expect(epochSeconds(file, { env: { EPOCH_SECONDS: "300" } })).toBe(300);
    expect(epochSeconds(file, { env: { EPOCH_SECONDS: "nope" } })).toBe(60);
  });
});
