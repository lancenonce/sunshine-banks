import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PERSONAS } from "@sunshine/shared";
import { buildServer } from "../src/server.js";
import { parsePowerClimatology, type Fetcher } from "../src/climatology.js";

const LAGOS_POWER = JSON.stringify({
  properties: {
    parameter: {
      ALLSKY_SFC_SW_DWN: {
        JAN: 4.9169, FEB: 4.7887, MAR: 4.9822, APR: 5.0297, MAY: 4.6766, JUN: 3.9456,
        JUL: 3.8198, AUG: 4.11, SEP: 4.1983, OCT: 4.6517, NOV: 5.0242, DEC: 4.9637, ANN: 4.5914,
      },
    },
  },
});

function fakeFetcher(body: string, calls: string[] = []): Fetcher {
  return async (url) => {
    calls.push(url);
    return { ok: true, status: 200, text: async () => body };
  };
}
const failingFetcher: Fetcher = async () => {
  throw new Error("network down");
};

async function makeApp(opts: { fetcher?: Fetcher; apiToken?: string; offline?: boolean } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "sunshine-api-"));
  const { app } = await buildServer({
    env: { port: 0, host: "127.0.0.1", apiToken: opts.apiToken ?? "", dataDir, offline: opts.offline ?? false },
    fetcher: opts.fetcher ?? failingFetcher,
  });
  return { app, dataDir };
}

describe("POST /quote", () => {
  it("prices the Lagos persona with live POWER climatology and caches it", async () => {
    const calls: string[] = [];
    const { app, dataDir } = await makeApp({ fetcher: fakeFetcher(LAGOS_POWER, calls) });
    const res = await app.inject({ method: "POST", url: "/quote", payload: PERSONAS.lagos.input });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.quoteId).toMatch(/^Q-[0-9a-z]+-[0-9a-f]{4}$/);
    expect(body.quote.status).toBe("ok");
    expect(body.quote.climatologySource).toBe("nasa-power");
    expect(body.climatology.sourceHash).toMatch(/^[0-9a-f]{64}$/);
    expect(body.quote.summaryText).toMatch(/₦/);
    expect(readdirSync(join(dataDir, "cache"))).toContain("power-clim-6.5_3.5.json");

    // Second call hits the in-memory cache, not the network.
    await app.inject({ method: "POST", url: "/quote", payload: PERSONAS.lagos.input });
    expect(calls).toHaveLength(1);
  });

  it("falls back to bundled climatology when POWER is down", async () => {
    const { app } = await makeApp();
    const res = await app.inject({ method: "POST", url: "/quote", payload: PERSONAS.kigali.input });
    expect(res.statusCode).toBe(200);
    expect(res.json().quote.climatologySource).toBe("nasa-power (bundled kigali)");
  });

  it("falls back to the market default far from any bundled city when offline", async () => {
    const { app } = await makeApp({ offline: true });
    const res = await app.inject({ method: "POST", url: "/quote", payload: { ...PERSONAS.lagos.input, lat: 12.0, lon: 8.52 } });
    expect(res.json().quote.climatologySource).toBe("market-default");
  });

  it("accepts a city name and bare appliance names", async () => {
    const { app } = await makeApp();
    const res = await app.inject({
      method: "POST",
      url: "/quote",
      payload: {
        market: "NG",
        city: "Surulere",
        gridSpendLocalPerMonth: 25_000,
        generatorFuelLocalPerWeek: 35_000,
        loads: [{ name: "Fridge" }, { name: "fan", count: 2 }, { name: "tv" }],
        wantsBattery: true,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.location.city).toBe("Surulere, Lagos");
    expect(body.quote.input.loads[1]).toMatchObject({ name: "fan", watts: 70, count: 2 });
  });

  it("returns helpful 400s the agent can relay", async () => {
    const { app } = await makeApp();
    const base = { market: "NG", gridSpendLocalPerMonth: 1000, wantsBattery: false, loads: [{ name: "fridge" }] };

    const city = await app.inject({ method: "POST", url: "/quote", payload: { ...base, city: "Nairobi" } });
    expect(city.statusCode).toBe(400);
    expect(city.json().error).toMatch(/unknown city "Nairobi".*Lagos/);

    const wrongMarket = await app.inject({ method: "POST", url: "/quote", payload: { ...base, city: "Kigali" } });
    expect(wrongMarket.json().error).toMatch(/not in market NG/);

    const appliance = await app.inject({ method: "POST", url: "/quote", payload: { ...base, loads: [{ name: "jacuzzi" }] } });
    expect(appliance.json().error).toMatch(/jacuzzi.*needs watts/);

    const schema = await app.inject({ method: "POST", url: "/quote", payload: { ...base, market: "KE" } });
    expect(schema.statusCode).toBe(400);
  });

  it("stores quotes for later lookup", async () => {
    const { app } = await makeApp();
    const { quoteId } = (await app.inject({ method: "POST", url: "/quote", payload: PERSONAS.lagos.input })).json();
    const got = await app.inject({ method: "GET", url: `/quotes/${quoteId}` });
    expect(got.statusCode).toBe(200);
    expect(got.json().quote.offer.kwp).toBeGreaterThan(0);
    expect((await app.inject({ method: "GET", url: "/quotes/Q-999" })).statusCode).toBe(404);
  });
});

describe("auth", () => {
  it("requires the bearer token except on /health", async () => {
    const { app } = await makeApp({ apiToken: "s3cret" });
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/quote", payload: PERSONAS.lagos.input })).statusCode).toBe(401);
    const ok = await app.inject({
      method: "POST",
      url: "/quote",
      payload: PERSONAS.lagos.input,
      headers: { authorization: "Bearer s3cret" },
    });
    expect(ok.statusCode).toBe(200);
  });
});

describe("parsePowerClimatology", () => {
  it("rejects POWER's -999 missing-data marker", () => {
    const bad = LAGOS_POWER.replace("3.9456", "-999");
    expect(() => parsePowerClimatology(bad)).toThrow(/missing/);
  });
});
