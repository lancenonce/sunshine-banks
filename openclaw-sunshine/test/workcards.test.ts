import { describe, expect, it } from "vitest";
import { cardMathText, cardText, toWorkCard, whyText } from "../src/workcards.js";

const quoteDetails = {
  ok: true,
  quoteId: "Q-abc-1234",
  result: {
    quoteId: "Q-abc-1234",
    quote: {
      status: "ok",
      formulaVersion: "pricing-0.2.0",
      currency: "NGN",
      math: [
        { label: "System", value: "2 kWp + 5 kWh" },
        { label: "Payment (I)", value: "$92.53/month × 36 = ₦138,800" },
      ],
      offer: { kwp: 2, batteryKwh: 5, price: { installmentLocal: 138_800 }, affordability: { capLocal: 157_500 } },
    },
  },
};

describe("work cards from tool results", () => {
  it("quote: the spec's one-liner, the engine's math, the quote id as a ref", () => {
    const c = toWorkCard("sunshine_quote", { market: "NG", apiKey: "nope" }, quoteDetails)!;
    expect(c.title).toBe("Quoted 2 kWp + 5 kWh · ₦138,800/mo · under your ₦157,500 cap");
    expect(c.math.map((l) => l.label)).toEqual(["System", "Payment (I)", "Formula"]);
    expect(c.refs).toEqual({ quoteId: "Q-abc-1234" });
    expect(c.inputs).toEqual({ market: "NG" }); // secrets-looking params are dropped
  });

  it("no card for failures or for tools without one", () => {
    expect(toWorkCard("sunshine_quote", {}, { ok: false, error: "x" })).toBeNull();
    expect(toWorkCard("sunshine_my_system", {}, { ok: true })).toBeNull();
  });

  it("switch and pool cards", () => {
    expect(toWorkCard("sunshine_set_appliance", { appliance: "the AC", on: true }, { ok: true, appliance: "ac", on: true })!.title).toBe(
      "Switched ac on remotely",
    );
    const pool = toWorkCard("sunshine_pool_report", {}, {
      ok: true,
      report: {
        loans: { active: 2, complete: 0 },
        historyEpochs: 1,
        weatherBalanceUsd: 0,
        weatherDragMonths: 0,
        yield: { label: "projected", projected: { projected: 0.1187, grossYield: 0.2, servicing: 0.02, sereelFee: 0.0044, fxReserveDrag: 0.04, liquidityDrag: 0.0136, assumptions: ["a"] }, realised: { value: null } },
      },
    })!;
    expect(pool.title).toBe("Senior yield 11.9% PROJECTED · 2 loans");
  });

  it("collapsed and expanded text", () => {
    const c = { ...toWorkCard("sunshine_quote", {}, quoteDetails)!, cardId: "WC-x", createdAt: "", hash: "ab".repeat(32) };
    expect(cardText(c)).toBe("🧾 Quoted 2 kWp + 5 kWh · ₦138,800/mo · under your ₦157,500 cap");
    expect(cardMathText(c)).toMatch(/• Payment \(I\): \$92\.53\/month × 36 = ₦138,800[\s\S]*card WC-x · abababababab/);
  });
});

describe("why replay (step 2.7)", () => {
  const full = {
    ...quoteDetails,
    result: {
      ...quoteDetails.result,
      location: { lat: 6.52, lon: 3.38, city: "Lagos" },
      climatology: { source: "NASA POWER climatology", sourceHash: "c0ffee".repeat(10) },
      quote: { ...quoteDetails.result.quote, fxLocalPerUsd: 1500, apr: { apr: 0.2654 }, adjustments: ["Term extended to 48 months to fit your budget"], suggestBattery: false },
    },
  };

  it("quote cards carry the engine's reasons and the data sources", () => {
    const c = toWorkCard("sunshine_quote", { market: "NG" }, full)!;
    expect(c.reasons).toEqual(["Passes the affordability check: ₦138,800/mo is within your ₦157,500 cap", "Term extended to 48 months to fit your budget"]);
    expect(c.sources[0]).toBe("Sun at Lagos: NASA POWER climatology (data hash c0ffeec0ffee)");
    expect(c.sources).toContain("Rate 26.54% APR and price from pricing engine pricing-0.2.0");
    expect(c.sources).toContain("FX 1,500 NGN/USD");
  });

  it("whyText: reasons, numbers, sources, and the hash check result", () => {
    const c = { ...toWorkCard("sunshine_quote", { market: "NG" }, full)!, cardId: "WC-1", createdAt: "2026-12-05T10:00:00.000Z", hash: "ab".repeat(32) };
    const ok = whyText({ ...c, verified: true });
    expect(ok).toMatch(/Decided because:\n• Passes the affordability check[\s\S]*The numbers:[\s\S]*Based on:\n• Sun at Lagos[\s\S]*✓ Unchanged since 2026-12-05 10:00 UTC/);
    expect(whyText({ ...c, verified: false })).toContain("⚠ This record no longer matches its hash");
    // Cards from before 2.7 (no reasons/sources) still replay.
    const old = whyText({ ...c, reasons: undefined, sources: undefined });
    expect(old).not.toContain("Decided because");
    expect(old).toContain("The numbers:");
  });
});
