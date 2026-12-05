import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildServer } from "../src/server.js";
import { openDb } from "../src/db.js";
import { canonicalJson, WorkCardStore } from "../src/workcards.js";

const auth = { authorization: "Bearer t" };
const as = (who: string) => ({ ...auth, "x-sunshine-requester": who });
const card = {
  tool: "sunshine_quote",
  title: "Quoted 2 kWp + 5 kWh · ₦138,800/mo · under your ₦157,500 cap",
  math: [{ label: "Payment (I)", value: "$92.53/month × 36" }],
  inputs: { market: "NG" },
  refs: { quoteId: "Q-abc-1234" },
};

async function makeApp() {
  const { app } = await buildServer({
    env: { port: 0, host: "127.0.0.1", apiToken: "t", dataDir: mkdtempSync(join(tmpdir(), "sunshine-wc-")), offline: true },
  });
  await app.ready();
  return app;
}

describe("work cards", () => {
  it("are stored with a stable hash and found by card id or by the quote they're about", async () => {
    const app = await makeApp();
    const res = await app.inject({ method: "POST", url: "/workcards", headers: as("telegram:1001"), payload: card });
    expect(res.statusCode).toBe(201);
    const saved = res.json();
    expect(saved.cardId).toMatch(/^WC-/);
    expect(saved.hash).toMatch(/^[0-9a-f]{64}$/);
    const again = (await app.inject({ method: "POST", url: "/workcards", headers: as("telegram:1001"), payload: { ...card } })).json();
    expect(again.hash).toBe(saved.hash); // same content, same hash
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}');

    expect((await app.inject({ method: "GET", url: `/workcards/${saved.cardId}`, headers: as("telegram:1001") })).json().title).toBe(card.title);
    expect((await app.inject({ method: "GET", url: "/workcards/Q-abc-1234", headers: as("telegram:1001") })).json().tool).toBe("sunshine_quote");
  });

  it("belong to the chat that caused them: others get 404; no token gets 401", async () => {
    const app = await makeApp();
    const saved = (await app.inject({ method: "POST", url: "/workcards", headers: as("telegram:1001"), payload: card })).json();
    expect((await app.inject({ method: "GET", url: `/workcards/${saved.cardId}`, headers: as("telegram:2002") })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/workcards/Q-abc-1234", headers: as("telegram:2002") })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/workcards/${saved.cardId}`, headers: auth })).statusCode).toBe(200); // admin
    expect((await app.inject({ method: "GET", url: `/workcards/${saved.cardId}` })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/workcards", headers: auth, payload: { ...card, tool: "rm -rf" } })).statusCode).toBe(400);
  });
});

describe("work cards: /why replay (step 2.7)", () => {
  it("keep reasons and sources, re-check the hash on read, and can be found by hash prefix", async () => {
    const app = await makeApp();
    const body = { ...card, reasons: ["Passes the affordability check"], sources: ["NASA POWER climatology"] };
    const saved = (await app.inject({ method: "POST", url: "/workcards", headers: as("telegram:1001"), payload: body })).json();
    const read = (await app.inject({ method: "GET", url: `/workcards/${saved.hash.slice(0, 12)}`, headers: as("telegram:1001") })).json();
    expect(read.cardId).toBe(saved.cardId);
    expect(read.reasons).toEqual(body.reasons);
    expect(read.sources).toEqual(body.sources);
    expect(read.verified).toBe(true);
    // A hash prefix doesn't cross chats either.
    expect((await app.inject({ method: "GET", url: `/workcards/${saved.hash.slice(0, 12)}`, headers: as("telegram:2002") })).statusCode).toBe(404);
  });

  it("an edited record no longer verifies", () => {
    const db = openDb();
    const store = new WorkCardStore(db);
    const saved = store.add({ ...card, reasons: ["original"] }, "telegram:1001");
    expect(store.find(saved.cardId, "telegram:1001")!.verified).toBe(true);
    db.prepare("UPDATE work_cards SET body = ? WHERE card_id = ?").run(JSON.stringify({ ...saved, title: "Quoted 1 kWp" }), saved.cardId);
    expect(store.find(saved.cardId, "telegram:1001")!.verified).toBe(false);
  });
});
