import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildServer } from "../src/server.js";

const TOKEN = "test-token";
const auth = { authorization: `Bearer ${TOKEN}` };
const EPOCH = 60;
const T0 = Date.UTC(2026, 11, 4, 11, 0, 30) / 1000;

async function makeApp(epochSeconds = EPOCH) {
  const clock = { t: T0 };
  const { app } = await buildServer({
    env: { port: 0, host: "127.0.0.1", apiToken: TOKEN, dataDir: mkdtempSync(join(tmpdir(), "sunshine-demo-")), offline: true },
    now: () => clock.t,
    epochSeconds,
  });
  await app.ready();
  const post = (url: string, payload: unknown = {}) => app.inject({ method: "POST", url, headers: auth, payload: payload as object });
  return { app, clock, post };
}

/** A normal month's sun for a 2 kWp site (sun index 1), a reading every 10 s. */
async function playMonth(a: Awaited<ReturnType<typeof makeApp>>) {
  a.clock.t = Math.ceil(a.clock.t / EPOCH) * EPOCH;
  for (let i = 0; i < 6; i++) {
    await a.app.inject({ method: "POST", url: "/telemetry", payload: { d: "sim", siteId: "lagos-001", t: Math.floor(a.clock.t), pW: 1530, cW: 1430, gW: -100, flags: 0 } });
    a.clock.t += 10;
  }
}

async function withSite() {
  const a = await makeApp();
  const res = await a.post("/sites", { customerName: "Ada", city: "lagos", kwp: 2, batteryKwh: 5 });
  return { ...a, agreementId: res.json().agreementId as string };
}

describe("demo controls (step 3.8)", () => {
  it("W = 0.70 makes the month's due 80% of the instalment (the floor), labelled demo, then pays back in sun", async () => {
    const a = await withSite();
    const set = (await a.post("/demo/weather", { W: 0.7 })).json();
    expect(set.scope).toBe("until-reset");
    expect(set.sites).toEqual(["lagos-001"]);

    await playMonth(a); // month 1, with the demo's cloudy W
    a.clock.t += 1;
    const st = (await a.app.inject({ method: "GET", url: `/agreements/${a.agreementId}`, headers: auth })).json();
    const m1 = st.history.at(-1);
    expect(m1.performance.W).toBe(0.7);
    expect(m1.performance.wSource).toMatch(/^demo: set by the operator \(cloudier than normal\)/);
    expect(m1.due.dueUsd).toBeCloseTo(st.agreement.installmentUsd * 0.8, 4);
    expect(st.state.weatherBalanceUsd).toBeCloseTo(st.agreement.installmentUsd * 0.2, 4);

    // Back to normal weather: the weather balance is repaid.
    await a.post("/demo/weather", { W: 1.3 });
    await playMonth(a);
    a.clock.t += 1;
    const after = (await a.app.inject({ method: "GET", url: `/agreements/${a.agreementId}`, headers: auth })).json();
    expect(after.state.weatherBalanceUsd).toBeLessThan(st.state.weatherBalanceUsd);
  });

  it("currency loses 25%: the local payment rises by at most the 10% quarterly cap", async () => {
    const a = await withSite();
    await playMonth(a);
    a.clock.t += 1;
    const r = (await a.post("/demo/fx", { market: "NG", currencyChange: -0.25 })).json();
    expect(r.now).toBeCloseTo(r.base / 0.75, 1);
    const e = r.effect[0];
    expect(e.fxRule).toBeTruthy();
    // Charged rate is capped at anchor × 1.1, so local due ≤ 1.1 × due USD × base rate.
    expect(e.projectedDueLocal).toBeLessThanOrEqual(e.projectedDueUsd * r.base * 1.1 + 1);
    const s = (await a.app.inject({ method: "GET", url: "/demo", headers: auth })).json();
    expect(s.fx.NG).toMatchObject({ demo: true, currencyChange: -0.25 });
  });

  it("reset clears every override; bad input and no token are refused", async () => {
    const a = await withSite();
    await a.post("/demo/weather", { W: 0.7, siteId: "lagos-001", scope: "month" });
    await a.post("/demo/fx", { market: "NG", localPerUsd: 2000 });
    const r = (await a.post("/demo/reset")).json();
    expect(r.weatherOverrides).toBe(1);
    expect(r.status.weather).toEqual([]);
    expect(r.status.fx.NG.demo).toBe(false);
    expect((await a.post("/demo/weather", { W: 0.1 })).statusCode).toBe(400); // below wMin
    expect((await a.post("/demo/weather", { W: 0.7, siteId: "nope" })).statusCode).toBe(404);
    expect((await a.post("/demo/fx", { market: "NG" })).statusCode).toBe(400);
    expect((await a.app.inject({ method: "POST", url: "/demo/reset" })).statusCode).toBe(401);
  });

  it("new-loan restarts a site's loan from next month with an empty history", async () => {
    const a = await withSite();
    await playMonth(a);
    await playMonth(a);
    a.clock.t += 1;
    const before = (await a.app.inject({ method: "GET", url: `/agreements/${a.agreementId}`, headers: auth })).json();
    expect(before.history.length).toBeGreaterThan(0);
    const r = (await a.post("/demo/new-loan", { siteId: "lagos-001" })).json();
    expect(r.agreementId).toBe(a.agreementId);
    expect(r.startsInSec).toBeGreaterThan(0);
    expect(r.startsInSec).toBeLessThanOrEqual(EPOCH);
    const after = (await a.app.inject({ method: "GET", url: `/agreements/${a.agreementId}`, headers: auth })).json();
    expect(after.history).toEqual([]);
    expect(after.agreement.installmentUsd).toBeCloseTo(before.agreement.installmentUsd, 6);
    const pool = (await a.app.inject({ method: "GET", url: "/pool/report", headers: auth })).json();
    expect(pool.loans.active).toBe(1);
    expect((await a.post("/demo/new-loan", { siteId: "nope" })).statusCode).toBe(404);
    expect((await a.app.inject({ method: "POST", url: "/demo/new-loan", payload: { siteId: "lagos-001" } })).statusCode).toBe(401);
  });

  it("don't exist with real monthly billing", async () => {
    const a = await makeApp(30 * 86_400);
    expect((await a.post("/demo/weather", { W: 0.7 })).statusCode).toBe(404);
    expect((await a.app.inject({ method: "GET", url: "/demo", headers: auth })).statusCode).toBe(404);
  });
});
