import type { QuoteInput } from "./types.js";

/**
 * Demo personas (spec §3, §4.9). Loads are spelled out in full so these stay pure data.
 * Lagos lands on the spec's 2 kWp + 5 kWh (deposit raised to 20%); Kigali on 3 kWp, no battery, 48 months.
 */
export const PERSONAS: Record<"lagos" | "kigali", { label: string; siteId: string; input: QuoteInput }> = {
  lagos: {
    label: "Adaeze, Lagos household on generator",
    siteId: "lagos-001",
    input: {
      market: "NG",
      lat: 6.5,
      lon: 3.36,
      gridSpendLocalPerMonth: 25_000,
      generatorFuelLocalPerWeek: 35_000,
      outageHoursPerDay: 10,
      wantsBattery: true,
      loads: [
        { name: "lights", watts: 60, hoursPerDay: 6, daytimeShare: 0.2, count: 2 },
        { name: "fan", watts: 70, hoursPerDay: 12, daytimeShare: 0.5, count: 3 },
        { name: "fridge", watts: 150, hoursPerDay: 14, daytimeShare: 0.5, count: 1 },
        { name: "tv", watts: 90, hoursPerDay: 8, daytimeShare: 0.3, count: 1 },
        { name: "pump", watts: 750, hoursPerDay: 1, daytimeShare: 0.9, count: 1 },
      ],
    },
  },
  kigali: {
    label: "Jean, Kigali shop on the grid",
    siteId: "kigali-001",
    input: {
      market: "RW",
      lat: -1.95,
      lon: 30.06,
      gridSpendLocalPerMonth: 120_000,
      wantsBattery: false,
      requestedDepositUsd: 490,
      loads: [
        { name: "lights", watts: 60, hoursPerDay: 10, daytimeShare: 0.7, count: 1 },
        { name: "fridge", watts: 150, hoursPerDay: 12, daytimeShare: 0.7, count: 2 },
        { name: "shop", watts: 300, hoursPerDay: 9, daytimeShare: 0.9, count: 3 },
        { name: "tv", watts: 90, hoursPerDay: 5, daytimeShare: 0.8, count: 1 },
      ],
    },
  },
};
