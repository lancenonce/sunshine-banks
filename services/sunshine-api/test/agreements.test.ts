import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildServer } from "../src/server.js";
import type { StoredQuote } from "../src/quotes.js";

const TOKEN = "test-token";
const auth = { authorization: `Bearer ${TOKEN}` };
const EPOCH = 60;
const T0 = Date.UTC(2026, 11, 4, 11, 0, 30) / 1000; // mid-month, so month 1 is the next one

async function makeApp(dataDir = mkdtempSync(join(tmpdir(), "sunshine-ag-")), clock = { t: T0 }) {
  const { app, state } = await buildServer({
    env: { port: 0, host: "127.0.0.1", apiToken: TOKEN, dataDir, offline: true },
    now: () => clock.t,
    epochSeconds: EPOCH,
  });
  await app.ready();
  const get = async (url: string, headers: Record<string, string> = auth) => app.inject({ method: "GET", url, headers });
  return { app, state, clock, dataDir, get };
}

type App = Awaited<ReturnType<typeof makeApp>>;

async function addSite(a: App) {
  const res = await a.app.inject({
    method: "POST",
    url: "/sites",
    headers: auth,
    payload: { customerName: "Ada", city: "lagos", kwp: 2, batteryKwh: 5 },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as { site: { siteId: string }; agreementId: string };
}

/**
 * Plays one billing month: a reading every 10 s. 2 kWp × 765 W = 1,530 W is a normal month's
 * sun (sun index 1 → PR 0.85). gW −100 means 100 W exported, so most solar is used on site.
 */
async function playMonth(a: App, pW = 1_530, cW = 1_430) {
  const start = Math.ceil(a.clock.t / EPOCH) * EPOCH;
  a.clock.t = start;
  for (let i = 0; i < 6; i++) {
    await a.app.inject({ method: "POST", url: "/telemetry", payload: { d: "sim", siteId: "lagos-001", t: Math.floor(a.clock.t), pW, cW, gW: cW - pW, flags: 0 } });
    a.clock.t += 10;
  }
}

/** Lets a month pass with the meter silent. */
const silentMonth = (a: App) => {
  a.clock.t = Math.ceil(a.clock.t / EPOCH) * EPOCH + EPOCH - 1;
};

const nextMonth = (a: App) => {
  a.clock.t = Math.ceil(a.clock.t / EPOCH) * EPOCH + 1;
};

describe("agreements: one per customer site, billed month by month", () => {
  it("a booked site gets an agreement that starts next month", async () => {
    const a = await makeApp();
    const { agreementId } = await addSite(a);
    expect(agreementId).toBe("AG-lagos-001");
    const s = (await a.get(`/agreements/${agreementId}`)).json();
    expect(s.agreement).toMatchObject({ siteId: "lagos-001", source: "market-default", tenorMonths: 36 });
    expect(s.agreement.principalUsd).toBeGreaterThan(0);
    expect(s.state).toMatchObject({ status: "active", monthsClosed: 0, weatherBalanceUsd: 0 });
    expect(s.current).toMatchObject({ k: 1, phase: "not-started" });
  });

  it("a typical month bills the instalment, with PR and self-consumption from the meter", async () => {
    const a = await makeApp();
    await addSite(a);
    await playMonth(a);
    nextMonth(a);
    const s = (await a.get("/agreements/AG-lagos-001")).json();
    const m = s.history[0];
    expect(m.k).toBe(1);
    expect(m.performance).toMatchObject({ W: 1, sunIndex: 1, pr: 0.85 });
    expect(m.performance.wSource).toMatch(/assumed typical/);
    expect(m.performance.scr).toBeCloseTo(1430 / 1530, 2);
    expect(m.flexSuspended).toBe(false);
    expect(m.due.dueUsd).toBeCloseTo(s.agreement.installmentUsd, 5);
    expect(m.fx.dueLocal).toBeCloseTo(s.agreement.installmentUsd * s.agreement.fxLocalPerUsdAtStart, 0);
    expect(s.state.outstandingUsd).toBeLessThan(s.agreement.principalUsd);
    expect(s.current).toMatchObject({ k: 2, phase: "term" });
  });

  it("a cloudy month (W 0.70) bills 80% and moves the rest into the weather balance", async () => {
    const a = await makeApp();
    await addSite(a);
    const start = Math.floor(a.clock.t / EPOCH) + 1;
    a.state.weather.set("lagos-001", start, { W: 0.7, source: "test: cloudy" });
    await playMonth(a);
    nextMonth(a);
    const s = (await a.get("/agreements/AG-lagos-001")).json();
    const I = s.agreement.installmentUsd;
    expect(s.history[0].due.dueUsd).toBeCloseTo(0.8 * I, 5);
    expect(s.state.weatherBalanceUsd).toBeCloseTo(0.2 * I, 5);
    expect(s.history[0].performance.pr).toBeCloseTo(0.85 / 0.7, 2); // same output, less sun allowed
  });

  it("a silent meter bills the fixed instalment; poor output in good sun opens a maintenance ticket", async () => {
    const a = await makeApp();
    await addSite(a);
    const start = Math.floor(a.clock.t / EPOCH) + 1;
    a.state.weather.set("lagos-001", start, { W: 0.7, source: "test" });
    silentMonth(a);
    await playMonth(a, 400, 300); // month 2: sensor covered, typical weather
    nextMonth(a);
    const s = (await a.get("/agreements/AG-lagos-001")).json();
    const [m1, m2] = s.history;
    expect(m1).toMatchObject({ flexSuspended: true });
    expect(m1.due.dueUsd).toBeCloseTo(s.agreement.installmentUsd, 5);
    expect(m2.performance.pr).toBeLessThan(0.7);
    expect(m2.maintenanceTicket).toBe(true);
    expect(m2.due.dueUsd).toBeCloseTo(s.agreement.installmentUsd, 5); // never lowers the payment
    expect(s.state.maintenanceTickets).toEqual([2]);
  });

  it("every 3 months the rate is reviewed: good PR and self-consumption cut it and re-amortise", async () => {
    const a = await makeApp();
    await addSite(a);
    for (let i = 0; i < 3; i++) await playMonth(a);
    nextMonth(a);
    const s = (await a.get("/agreements/AG-lagos-001")).json();
    const review = s.history[2].ratchet;
    expect(review.changes.map((c: { delta: number }) => c.delta)).toEqual([-0.005, -0.0025]);
    expect(review.summary).toMatch(/PR 0\.85.*self-consumption 9\d%/);
    expect(s.state.apr).toBeCloseTo(s.agreement.apr - 0.0075, 6);
    expect(s.state.installmentUsd).toBeLessThan(s.agreement.installmentUsd);
  });

  it("pool report: yield is 'projected' until 3 months of history, then 'realised'", async () => {
    const a = await makeApp();
    await addSite(a);
    await playMonth(a);
    nextMonth(a);
    let r = (await a.get("/pool/report")).json();
    expect(r.loans).toEqual({ active: 1, complete: 0 });
    expect(r.yield.label).toBe("projected");
    expect(r.yield.projected.projected).toBeGreaterThan(0.05);
    expect(r.yield.projected.assumptions.length).toBeGreaterThan(0);
    expect(r.historyEpochs).toBe(1);
    await playMonth(a);
    await playMonth(a);
    nextMonth(a);
    r = (await a.get("/pool/report")).json();
    expect(r.yield.label).toBe("realised");
    expect(r.yield.realised.value).toBeGreaterThan(0);
    expect(r.sitesOnline).toBe(1);
  });

  it("loan data needs the token; the live site shows this month's W and PR publicly", async () => {
    const a = await makeApp();
    await addSite(a);
    expect((await a.get("/agreements", {})).statusCode).toBe(401);
    expect((await a.get("/agreements/AG-lagos-001", {})).statusCode).toBe(401);
    expect((await a.get("/pool/report", {})).statusCode).toBe(401);
    // Two readings 10 s apart in the current month.
    a.clock.t = Math.ceil(a.clock.t / EPOCH) * EPOCH + 1;
    for (let i = 0; i < 2; i++) {
      await a.app.inject({ method: "POST", url: "/telemetry", payload: { d: "sim", siteId: "lagos-001", t: Math.floor(a.clock.t), pW: 1_530, cW: 1_430, gW: -100, flags: 0 } });
      a.clock.t += 10;
    }
    const live = (await a.get("/sites/lagos-001/live", {})).json();
    expect(live.performance).toMatchObject({ W: 1, pr: 0.85 });
  });

  it("agreements, closed months and quotes survive an API restart; removing a site removes its agreement", async () => {
    const a = await makeApp();
    await addSite(a);
    await playMonth(a);
    nextMonth(a);
    await a.get("/agreements/AG-lagos-001");
    const q = a.state.quotes.add({ quote: { status: "ok" } as StoredQuote["quote"], location: { lat: 6.5, lon: 3.4 }, climatology: { source: "test" } });
    await a.app.close();

    const b = await makeApp(a.dataDir, a.clock);
    const list = (await b.get("/agreements")).json().agreements;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ agreementId: "AG-lagos-001", month: 1 });
    expect((await b.get("/agreements/AG-lagos-001")).json().history[0].performance.pr).toBe(0.85);
    expect(b.state.quotes.get(q.quoteId)?.quoteId).toBe(q.quoteId);

    await b.app.inject({ method: "DELETE", url: "/sites/lagos-001", headers: auth });
    expect((await b.get("/agreements/AG-lagos-001")).statusCode).toBe(404);
    await b.app.close();
  });
});
