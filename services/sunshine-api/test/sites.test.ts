import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PERSONAS } from "@sunshine/shared";
import { buildServer } from "../src/server.js";

async function makeApp(opts: { apiToken?: string; dataDir?: string } = {}) {
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), "sunshine-sites-"));
  const { app } = await buildServer({
    env: { port: 0, host: "127.0.0.1", apiToken: opts.apiToken ?? "", dataDir, offline: true },
  });
  await app.ready();
  return { app, dataDir };
}

const chidi = { customerName: "Chidi", city: "Abuja", kwp: 2.5, batteryKwh: 8 };

describe("customer sites", () => {
  it("starts with no sites: cards come from customers, not fixed locations", async () => {
    const { app } = await makeApp();
    expect((await app.inject({ method: "GET", url: "/sites" })).json().sites).toEqual([]);
  });

  it("registers a customer in a known city and numbers sites per city", async () => {
    const { app } = await makeApp();
    const a = (await app.inject({ method: "POST", url: "/sites", payload: chidi })).json().site;
    expect(a).toMatchObject({ siteId: "abuja-001", customer: { name: "Chidi" }, city: "Abuja", market: "NG", kwp: 2.5, batteryKwh: 8 });
    const b = (await app.inject({ method: "POST", url: "/sites", payload: { ...chidi, customerName: "Ngozi" } })).json().site;
    expect(b.siteId).toBe("abuja-002");
    const live = (await app.inject({ method: "GET", url: "/sites/abuja-001/live" })).json();
    expect(live.online).toBe(false);
  });

  it("gives hand-added customers market-default economics, or the values you pass", async () => {
    const { app } = await makeApp();
    const a = (await app.inject({ method: "POST", url: "/sites", payload: chidi })).json().site;
    expect(a.economics.source).toBe("market-default");
    expect(a.economics.currencySymbol).toBe("₦");
    expect(a.economics.costPerKwhLocal).toBeCloseTo(1000 / 1.5 + 40); // generator kWh in Nigeria
    expect(a.economics.paymentLocal).toBeGreaterThan(0);
    expect(a.economics.expectedSavingLocal).toBeGreaterThan(0);
    const b = (
      await app.inject({ method: "POST", url: "/sites", payload: { ...chidi, paymentLocal: 38_900, costPerKwhLocal: 500 } })
    ).json().site;
    expect(b.economics).toMatchObject({ source: "manual", paymentLocal: 38_900, costPerKwhLocal: 500 });
  });

  it("rejects unknown cities and bad sizes with a helpful message", async () => {
    const { app } = await makeApp();
    const bad = await app.inject({ method: "POST", url: "/sites", payload: { ...chidi, city: "Atlantis" } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/unknown city "Atlantis"/);
    expect((await app.inject({ method: "POST", url: "/sites", payload: { ...chidi, kwp: 0 } })).statusCode).toBe(400);
  });

  it("persists sites across restarts", async () => {
    const first = await makeApp();
    await first.app.inject({ method: "POST", url: "/sites", payload: chidi });
    await first.app.close();
    const second = await makeApp({ dataDir: first.dataDir });
    const { sites } = (await second.app.inject({ method: "GET", url: "/sites" })).json();
    expect(sites.map((s: { siteId: string }) => s.siteId)).toEqual(["abuja-001"]);
  });

  it("removes a site and its card data", async () => {
    const { app } = await makeApp();
    await app.inject({ method: "POST", url: "/sites", payload: chidi });
    expect((await app.inject({ method: "DELETE", url: "/sites/abuja-001" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/sites/abuja-001/live" })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: "/sites/abuja-001" })).statusCode).toBe(404);
  });

  it("books a site from an accepted quote's offer, once", async () => {
    const { app } = await makeApp();
    const q = (await app.inject({ method: "POST", url: "/quote", payload: PERSONAS.lagos.input })).json();
    expect(q.quote.status).toBe("ok");
    const res = await app.inject({ method: "POST", url: `/quotes/${q.quoteId}/accept`, payload: { customerName: "Ada" } });
    expect(res.statusCode).toBe(201);
    expect(res.json().site).toMatchObject({
      customer: { name: "Ada" },
      market: "NG",
      kwp: q.quote.offer.kwp,
      batteryKwh: q.quote.offer.batteryKwh,
      quoteId: q.quoteId,
      economics: {
        source: "quote",
        paymentLocal: q.quote.offer.price.installmentLocal,
        costPerKwhLocal: q.quote.offer.affordability.effectiveCostPerKwh,
        expectedSavingLocal: q.quote.offer.affordability.cDisplaced,
      },
      loads: q.quote.input.loads,
    });
    const again = await app.inject({ method: "POST", url: `/quotes/${q.quoteId}/accept`, payload: { customerName: "Ada" } });
    expect(again.json().site.siteId).toBe(res.json().site.siteId);
    expect((await app.inject({ method: "GET", url: "/sites" })).json().sites).toHaveLength(1);
    expect((await app.inject({ method: "POST", url: "/quotes/Q-404/accept", payload: { customerName: "Ada" } })).statusCode).toBe(404);
  });

  it("needs the API token to add or remove customers, but not to read them", async () => {
    const { app } = await makeApp({ apiToken: "s3cret" });
    expect((await app.inject({ method: "POST", url: "/sites", payload: chidi })).statusCode).toBe(401);
    const ok = await app.inject({ method: "POST", url: "/sites", headers: { authorization: "Bearer s3cret" }, payload: chidi });
    expect(ok.statusCode).toBe(201);
    expect((await app.inject({ method: "DELETE", url: "/sites/abuja-001" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/sites" })).statusCode).toBe(200);
  });
});
