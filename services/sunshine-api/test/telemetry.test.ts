import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildServer } from "../src/server.js";
import { localDate } from "../src/telemetry.js";

// 2026-12-04 12:00:00 Lagos (UTC+1) = 11:00 UTC.
const NOON_LAGOS = Date.UTC(2026, 11, 4, 11, 0, 0) / 1000;

async function makeApp(apiToken = "") {
  let clock = NOON_LAGOS;
  const { app } = await buildServer({
    env: { port: 0, host: "127.0.0.1", apiToken, dataDir: mkdtempSync(join(tmpdir(), "sunshine-tel-")), offline: true },
    now: () => clock,
  });
  await app.ready();
  const reg = await app.inject({
    method: "POST",
    url: "/sites",
    headers: apiToken ? { authorization: `Bearer ${apiToken}` } : {},
    payload: { customerName: "Ada", city: "lagos", kwp: 2, batteryKwh: 5 },
  });
  expect(reg.json().site.siteId).toBe("lagos-001");
  return { app, tick: (sec: number) => (clock += sec) };
}

const reading = (over: Partial<Record<string, number>> = {}) => ({
  d: "sim-lagos",
  siteId: "lagos-001",
  t: NOON_LAGOS,
  pW: 1_700,
  cW: 700,
  gW: -1_000,
  flags: 0,
  ...over,
});

describe("POST /telemetry and /sites/:id/live", () => {
  it("integrates energy between readings (trapezoid, Wh)", async () => {
    const { app, tick } = await makeApp();
    await app.inject({ method: "POST", url: "/telemetry", payload: reading() });
    tick(36); // 36 s = 0.01 h
    const res = await app.inject({ method: "POST", url: "/telemetry", payload: reading() });
    expect(res.statusCode).toBe(200);
    const live = (await app.inject({ method: "GET", url: "/sites/lagos-001/live" })).json();
    expect(live.online).toBe(true);
    expect(live.today.whProduced).toBeCloseTo(17); // 1700 W × 0.01 h
    expect(live.today.whConsumed).toBeCloseTo(7);
    expect(live.today.whExported).toBeCloseTo(10);
    expect(live.today.whImported).toBe(0);
    expect(live.today.whSelfConsumed).toBeCloseTo(7);
    expect(live.today.selfConsumption).toBeCloseTo(7 / 17);
    expect(live.today.date).toBe("2026-12-04");
    expect(live.devices).toEqual(["sim-lagos"]);
  });

  it("does not integrate across long gaps, and goes offline after 30 s", async () => {
    const { app, tick } = await makeApp();
    await app.inject({ method: "POST", url: "/telemetry", payload: reading() });
    tick(600);
    await app.inject({ method: "POST", url: "/telemetry", payload: reading() });
    let live = (await app.inject({ method: "GET", url: "/sites/lagos-001/live" })).json();
    expect(live.today.whProduced).toBe(0);
    tick(31);
    live = (await app.inject({ method: "GET", url: "/sites/lagos-001/live" })).json();
    expect(live.online).toBe(false);
  });

  it("resets totals at local midnight", async () => {
    const { app, tick } = await makeApp();
    await app.inject({ method: "POST", url: "/telemetry", payload: reading() });
    tick(30);
    await app.inject({ method: "POST", url: "/telemetry", payload: reading() });
    tick(12 * 3600); // past midnight in Lagos
    const live = (await app.inject({ method: "GET", url: "/sites/lagos-001/live" })).json();
    expect(live.today.date).toBe("2026-12-05");
    expect(live.today.whProduced).toBe(0);
  });

  it("rejects unknown sites and malformed readings", async () => {
    const { app } = await makeApp();
    expect((await app.inject({ method: "POST", url: "/telemetry", payload: { ...reading(), siteId: "mars-001" } })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/telemetry", payload: { ...reading(), pW: "lots" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/sites/mars-001/live" })).statusCode).toBe(404);
  });

  it("lists registered customers only", async () => {
    const { app } = await makeApp();
    const { sites } = (await app.inject({ method: "GET", url: "/sites" })).json();
    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({ siteId: "lagos-001", customer: { name: "Ada" }, city: "Lagos", kwp: 2, batteryKwh: 5 });
  });

  it("keeps telemetry and site reads open when API auth is on, but not /quote", async () => {
    const { app } = await makeApp("s3cret");
    expect((await app.inject({ method: "POST", url: "/telemetry", payload: reading() })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/sites/lagos-001/live" })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/quote", payload: {} })).statusCode).toBe(401);
  });
});

describe("WebSocket /ws", () => {
  it("sends a snapshot, then each new reading", async () => {
    const { app } = await makeApp();
    const messages: Array<{ type: string; siteId?: string }> = [];
    const ws = await app.injectWS("/ws", {}, { onInit: (sock) => sock.on("message", (data) => messages.push(JSON.parse(String(data)))) });
    const got = (n: number) =>
      new Promise<void>((resolve) => {
        const check = () => (messages.length >= n ? resolve() : setTimeout(check, 5));
        check();
      });
    await got(1);
    expect(messages[0]!.type).toBe("snapshot");
    await app.inject({ method: "POST", url: "/telemetry", payload: reading() });
    await got(2);
    expect(messages[1]).toMatchObject({ type: "telemetry", siteId: "lagos-001" });
    ws.terminate();
    await app.close();
  });
});

describe("localDate", () => {
  it("uses the market's UTC offset", () => {
    const lateUtc = Date.UTC(2026, 11, 4, 23, 30) / 1000;
    expect(localDate(lateUtc, 0)).toBe("2026-12-04");
    expect(localDate(lateUtc, 1)).toBe("2026-12-05");
  });
});

describe("dashboard", () => {
  it("serves the page and its assets without auth, and nothing else", async () => {
    const { app } = await makeApp("s3cret");
    const page = await app.inject({ method: "GET", url: "/" });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toMatch(/text\/html/);
    expect(page.body).toContain("Sunshine");
    expect((await app.inject({ method: "GET", url: "/dashboard/dashboard.js" })).headers["content-type"]).toMatch(/javascript/);
    expect((await app.inject({ method: "GET", url: "/dashboard/..%2F..%2F.env" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/dashboard/package.json" })).statusCode).toBe(404);
  });
});
