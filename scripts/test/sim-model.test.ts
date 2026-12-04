import { describe, expect, it } from "vitest";
import { gridWatts, irradianceFromLux, loadWatts, pvWatts } from "../sim-model.js";

describe("§11.4 lux → simulated solar", () => {
  it("maps lux to irradiance, capped at 1000 W/m²", () => {
    expect(irradianceFromLux(10_000, 20_000)).toBe(500);
    expect(irradianceFromLux(50_000, 20_000)).toBe(1000);
    expect(irradianceFromLux(100, 0)).toBe(0);
  });

  it("P_pv = kWp × 1000 × G/1000 × 0.85", () => {
    expect(pvWatts(2, 1000)).toBe(1700);
    expect(pvWatts(3, 500)).toBeCloseTo(1275);
  });

  it("grid = load − PV (export negative)", () => {
    const load = loadWatts(["fridge", "fans", "tv"]);
    expect(load).toBe(380);
    expect(gridWatts(load, 1700)).toBe(-1320);
  });
});
