import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { applyChanges, changedLines, EMPTY_MEMORY, fieldChanges, lineDiff, MemoryError, MemoryStore, renderMemory } from "../src/memory.js";
import { buildServer } from "../src/server.js";
import { WorkCardStore } from "../src/workcards.js";

const lagos = {
  market: "NG" as const,
  city: "Lagos",
  gridSpendLocalPerMonth: 25_000,
  generatorFuelLocalPerWeek: 15_000,
  outageHoursPerDay: 8,
  loads: [{ name: "lights", count: 4 }, { name: "fridge" }],
  wantsBattery: true,
};
const ME = "telegram:1001";

describe("memory file and diff engine", () => {
  it("renders the same body the same way, with every pricing fact marked self-reported", () => {
    const md = renderMemory({ facts: lagos, prefs: { payday: 25 } });
    expect(md).toBe(renderMemory({ facts: { ...lagos }, prefs: { payday: 25 } }));
    expect(md).toContain("- Generator fuel: ₦15,000 / week (self-reported)");
    expect(md).toContain("- Appliances: 4× lights, fridge (self-reported)");
    expect(md).toContain("- Payday: day 25 of the month");
    expect(renderMemory(EMPTY_MEMORY)).toContain("## Pricing facts\n- (nothing yet)");
  });

  it("line diff keeps order and marks only what changed", () => {
    expect(lineDiff(["a", "b", "c"], ["a", "x", "c", "d"])).toEqual([
      { op: " ", line: "a" },
      { op: "-", line: "b" },
      { op: "+", line: "x" },
      { op: " ", line: "c" },
      { op: "+", line: "d" },
    ]);
    const before = { facts: lagos, prefs: {} };
    const after = applyChanges(before, { facts: { generatorFuelLocalPerWeek: 40_000 } });
    expect(changedLines(before, after)).toEqual(["- Generator fuel: ₦15,000 / week (self-reported)", "+ Generator fuel: ₦40,000 / week (self-reported)"]);
    expect(fieldChanges(before, after)).toEqual([
      { section: "facts", key: "generatorFuelLocalPerWeek", label: "Generator fuel", from: "₦15,000 / week", to: "₦40,000 / week" },
    ]);
  });

  it("null clears a field; absent keeps it", () => {
    const b = applyChanges({ facts: lagos, prefs: { tone: "brief" } }, { facts: { outageHoursPerDay: null }, prefs: {} });
    expect(b.facts.outageHoursPerDay).toBeUndefined();
    expect(b.facts.city).toBe("Lagos");
    expect(b.prefs.tone).toBe("brief");
  });
});

describe("memory store", () => {
  it("quote intake writes a version only when facts change; memoryRef names version and hash", () => {
    const s = new MemoryStore(openDb());
    const v1 = s.record(ME, lagos);
    expect(v1.version).toBe(1);
    expect(v1.memoryRef).toMatch(/^v1-[0-9a-f]{8}$/);
    expect(s.record(ME, lagos).version).toBe(1); // same facts: no new version
    expect(s.record(ME, { gridSpendLocalPerMonth: 30_000 }).version).toBe(2);
    expect(s.history(ME).map((h) => h.reason)).toEqual(["quote intake", "quote intake"]);
  });

  it("a pricing fact waits for confirmation; preferences apply at once", () => {
    const s = new MemoryStore(openDb());
    s.record(ME, lagos);
    const p = s.propose(ME, { facts: { generatorFuelLocalPerWeek: 40_000 } });
    expect(p.status).toBe("pending");
    expect(s.current(ME).version).toBe(1); // nothing applied yet
    const done = s.confirm(ME, (p as { pendingId: string }).pendingId);
    expect(done.toVersion).toBe(2);
    expect(done.pricingChanged).toBe(true);
    expect(s.current(ME).body.facts.generatorFuelLocalPerWeek).toBe(40_000);

    const pref = s.propose(ME, { prefs: { payday: 25, tone: "brief" } });
    expect(pref.status).toBe("applied");
    expect(s.current(ME).version).toBe(3);
    expect(s.propose(ME, { prefs: { payday: 25 } }).status).toBe("unchanged");
  });

  it("never applies a diff the user didn't see: stale, expired, someone else's", () => {
    let t = 1_000_000;
    const s = new MemoryStore(openDb(), () => t);
    s.record(ME, lagos);
    const a = s.propose(ME, { facts: { generatorFuelLocalPerWeek: 40_000 } }) as { pendingId: string };
    s.record(ME, { gridSpendLocalPerMonth: 1 }); // memory moves on
    expect(() => s.confirm(ME, a.pendingId)).toThrow(expect.objectContaining({ status: 409, code: "stale" }));

    const b = s.propose(ME, { facts: { outageHoursPerDay: 2 } }) as { pendingId: string };
    expect(() => s.confirm("telegram:2002", b.pendingId)).toThrow(MemoryError); // not theirs
    t += 31 * 60_000;
    expect(() => s.confirm(ME, b.pendingId)).toThrow(expect.objectContaining({ status: 410 }));
  });

  it("forget me deletes every version, pending change and work card for that chat only", () => {
    const db = openDb();
    const s = new MemoryStore(db);
    const cards = new WorkCardStore(db);
    s.record(ME, lagos);
    s.propose(ME, { facts: { outageHoursPerDay: 2 } });
    cards.add({ tool: "sunshine_quote", title: "t", math: [], inputs: {}, refs: { quoteId: "Q-1" } }, ME);
    cards.add({ tool: "sunshine_quote", title: "t", math: [], inputs: {}, refs: { quoteId: "Q-2" } }, "telegram:2002");
    s.record("telegram:2002", lagos);
    expect(s.forget(ME)).toEqual({ forgotten: true, versions: 1, cards: 1 });
    expect(s.current(ME).version).toBe(0);
    expect(cards.find("Q-1")).toBeUndefined();
    expect(s.current("telegram:2002").version).toBe(1);
    expect(cards.find("Q-2", "telegram:2002")).toBeDefined();
  });
});

describe("memory routes", () => {
  async function app() {
    const { app } = await buildServer({
      env: { port: 0, host: "127.0.0.1", apiToken: "t", dataDir: mkdtempSync(join(tmpdir(), "sunshine-mem-")), offline: true },
    });
    await app.ready();
    return app;
  }
  const h = (who?: string) => ({ authorization: "Bearer t", ...(who && { "x-sunshine-requester": who }) });

  it("propose → confirm over HTTP, scoped to the requester; token and requester required", async () => {
    const a = await app();
    await a.inject({ method: "POST", url: "/me/memory/record", headers: h(ME), payload: { facts: lagos } });
    const p = (await a.inject({ method: "POST", url: "/me/memory/propose", headers: h(ME), payload: { facts: { generatorFuelLocalPerWeek: 40_000 } } })).json();
    expect(p.status).toBe("pending");
    expect(p.diff).toEqual(["- Generator fuel: ₦15,000 / week (self-reported)", "+ Generator fuel: ₦40,000 / week (self-reported)"]);
    expect((await a.inject({ method: "POST", url: "/me/memory/confirm", headers: h("telegram:2002"), payload: { pendingId: p.pendingId } })).statusCode).toBe(404);
    const ok = (await a.inject({ method: "POST", url: "/me/memory/confirm", headers: h(ME), payload: { pendingId: p.pendingId } })).json();
    expect(ok.view.version).toBe(2);
    expect((await a.inject({ method: "GET", url: "/me/memory", headers: h("telegram:2002") })).json().version).toBe(0);

    expect((await a.inject({ method: "GET", url: "/me/memory", headers: h() })).statusCode).toBe(400);
    expect((await a.inject({ method: "GET", url: "/me/memory" })).statusCode).toBe(401);
    expect((await a.inject({ method: "POST", url: "/me/memory/propose", headers: h(ME), payload: { facts: { apr: 0.05 } } })).statusCode).toBe(400);
    expect((await a.inject({ method: "POST", url: "/me/memory/propose", headers: h(ME), payload: { prefs: { reminderTime: "25:99" } } })).statusCode).toBe(400);
    expect((await a.inject({ method: "DELETE", url: "/me/memory", headers: h(ME) })).json()).toMatchObject({ forgotten: true, versions: 2 });
  });
});
