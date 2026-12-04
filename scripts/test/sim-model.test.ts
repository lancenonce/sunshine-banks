import { describe, expect, it } from "vitest";
import { gridWatts, irradianceFromLux, loadsFromQuote, loadWatts, pvWatts, stepBattery } from "../sim-model.js";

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

  it("battery soaks up surplus first, then exports", () => {
    // 8 kWh, half full, 1,900 W solar vs 380 W load for 10 s: charges 1,520 W, no export.
    const step = stepBattery({ capWh: 8000, socWh: 4000 }, 1900, 380, 10);
    expect(step.bW).toBe(1520);
    expect(step.gW).toBe(0);
    expect(step.socWh).toBeCloseTo(4000 + (1520 * 10) / 3600);
    // Full battery: surplus goes to the grid.
    const full = stepBattery({ capWh: 8000, socWh: 8000 }, 1900, 380, 10);
    expect(full.bW).toBe(0);
    expect(full.gW).toBe(-1520);
  });

  it("battery covers a deficit down to its reserve, then the grid takes over", () => {
    const night = stepBattery({ capWh: 8000, socWh: 4000 }, 0, 380, 10);
    expect(night.bW).toBe(-380);
    expect(night.gW).toBe(0);
    const empty = stepBattery({ capWh: 8000, socWh: 800 }, 0, 380, 10); // at the 10% reserve
    expect(empty.bW).toBe(0);
    expect(empty.gW).toBe(380);
    // Limited to 0.5 C: an 8 kWh battery gives at most 4 kW.
    expect(stepBattery({ capWh: 8000, socWh: 6000 }, 0, 6000, 10).gW).toBe(2000);
  });

  it("no battery means grid = load − PV", () => {
    expect(stepBattery({ capWh: 0, socWh: 0 }, 1900, 380, 10)).toMatchObject({ bW: 0, gW: -1520 });
  });

  it("maps quoted loads to toggle keys with counts folded into watts", () => {
    const loads = loadsFromQuote([
      { name: "lights", watts: 10, count: 8 },
      { name: "fridge", watts: 150 },
    ]);
    expect(loads).toEqual([
      { key: "1", label: "8× lights", watts: 80 },
      { key: "2", label: "fridge", watts: 150 },
    ]);
  });
});
