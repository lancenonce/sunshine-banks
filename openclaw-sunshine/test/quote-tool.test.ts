import { describe, expect, it } from "vitest";
import { Value } from "typebox/value";
import { SunshineClient, type FetchLike } from "../src/client.js";
import { readConfig } from "../src/config.js";
import { QuoteParams, createQuoteTool } from "../src/tools/quote.js";

const okResponse = {
  quoteId: "Q-1-abcd",
  createdAt: "2026-12-04T20:00:00Z",
  location: { lat: 6.5, lon: 3.36, city: "Surulere, Lagos" },
  climatology: { source: "nasa-power", sourceHash: "ab".repeat(32) },
  quote: {
    status: "ok",
    formulaVersion: "pricing-0.1.0",
    currency: "NGN",
    fxLocalPerUsd: 1500,
    summaryText: "Today you spend about ₦176,600/month on power.\nProposed: 2 kWp solar + 5 kWh battery.",
    adjustments: [],
    suggestBattery: false,
    math: [],
    apr: { apr: 0.2191 },
    offer: {
      stage: "base", kwp: 2, batteryKwh: 5, tenorMonths: 36, depositShare: 0.15,
      price: { capexUsd: 2850, depositUsd: 427.5, principalUsd: 2422.5, installmentUsd: 92.4, installmentLocal: 138600 },
      affordability: { capLocal: 158900, cDisplaced: 176600, passes: true },
    },
  },
};

function fakeFetch(status: number, body: unknown, seen: { url?: string; init?: RequestInit } = {}): FetchLike {
  return async (url, init) => {
    seen.url = url;
    seen.init = init;
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
}

const params = {
  market: "NG" as const,
  city: "Surulere",
  gridSpendLocalPerMonth: 25_000,
  generatorFuelLocalPerWeek: 35_000,
  loads: [{ name: "fridge" }, { name: "fan", count: 3 }],
  wantsBattery: true,
};

describe("sunshine_quote tool", () => {
  it("schema accepts the agent's natural call and rejects bad markets / extra keys", () => {
    expect(Value.Check(QuoteParams, params)).toBe(true);
    expect(Value.Check(QuoteParams, { ...params, market: "KE" })).toBe(false);
    expect(Value.Check(QuoteParams, { ...params, apr: 0.05 })).toBe(false); // the model cannot pass a rate
    expect(Value.Check(QuoteParams, { ...params, loads: [] })).toBe(false);
  });

  it("posts to /quote with the bearer token and returns the verbatim summary", async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const client = new SunshineClient(readConfig({ apiBaseUrl: "http://api.test/", apiToken: "t0k" }), fakeFetch(200, okResponse, seen));
    const res = await createQuoteTool(client).execute("call-1", params);
    expect(seen.url).toBe("http://api.test/quote");
    expect((seen.init?.headers as Record<string, string>).authorization).toBe("Bearer t0k");
    expect(JSON.parse(String(seen.init?.body))).toMatchObject({ market: "NG", city: "Surulere" });
    expect(res.content[0]!.text).toContain("Proposed: 2 kWp solar + 5 kWh battery.");
    expect(res.content[0]!.text).toContain("quote Q-1-abcd");
    expect(res.details).toMatchObject({ ok: true, quoteId: "Q-1-abcd" });
    // Reserved outcome key must not leak to the top level of details.
    expect(Object.keys(res.details)).not.toContain("status");
  });

  it("relays API errors plainly and tells the model not to guess", async () => {
    const client = new SunshineClient(readConfig({ apiBaseUrl: "http://api.test" }), fakeFetch(400, { error: 'unknown city "Nairobi"' }));
    const res = await createQuoteTool(client).execute("call-2", { ...params, city: "Nairobi" });
    expect(res.details).toEqual({ ok: false, error: 'unknown city "Nairobi"' });
    expect(res.content[0]!.text).toMatch(/Do not estimate or invent any numbers/);
  });

  it("reports an unreachable API as a failure, not a crash", async () => {
    const client = new SunshineClient(readConfig({ apiBaseUrl: "http://api.test" }), async () => {
      throw new Error("ECONNREFUSED");
    });
    const res = await createQuoteTool(client).execute("call-3", params);
    expect(res.details).toMatchObject({ ok: false });
    expect((res.details as { error: string }).error).toMatch(/unreachable/);
  });

  it("config requires apiBaseUrl", () => {
    const saved = process.env.SUNSHINE_API_URL;
    delete process.env.SUNSHINE_API_URL;
    expect(() => readConfig({})).toThrow(/apiBaseUrl/);
    if (saved) process.env.SUNSHINE_API_URL = saved;
  });
});
