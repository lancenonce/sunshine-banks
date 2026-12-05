import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { controllableAppliances, findAppliance } from "@sunshine/shared";
import { buildServer } from "../src/server.js";
import { parseRequester } from "../src/remote.js";

const TOKEN = "s3cret";
const auth = { authorization: `Bearer ${TOKEN}` };
const as = (who: string) => ({ ...auth, "x-sunshine-requester": who });
const ATON = "telegram:1001";
const NGOZI = "telegram:2002";

async function makeApp(opts: { apiToken?: string } = {}) {
  let clock = Date.UTC(2026, 11, 5, 11, 0, 0) / 1000;
  const { app } = await buildServer({
    env: { port: 0, host: "127.0.0.1", apiToken: opts.apiToken ?? TOKEN, dataDir: mkdtempSync(join(tmpdir(), "sunshine-remote-")), offline: true },
    now: () => clock,
  });
  await app.ready();
  const headers = opts.apiToken === "" ? {} : auth;
  const add = async (customerName: string, city: string) =>
    (await app.inject({ method: "POST", url: "/sites", headers, payload: { customerName, city, kwp: 2.5, batteryKwh: 8 } })).json().site;
  const code = async (siteId: string) => (await app.inject({ method: "POST", url: `/sites/${siteId}/link-code`, headers })).json().code as string;
  const link = (who: string, c: string) => app.inject({ method: "POST", url: "/me/link", headers: as(who), payload: { code: c } });
  const telemetry = (siteId: string, apps?: number[]) =>
    app.inject({ method: "POST", url: "/telemetry", payload: { d: `sim-${siteId}`, siteId, t: 0, pW: 1900, cW: 380, gW: 0, flags: 0, ...(apps ? { apps } : {}) } });
  return { app, add, code, link, telemetry, tick: (s: number) => (clock += s) };
}

describe("linking a chat account to a customer site", () => {
  it("links with a one-time code; the code can't be reused", async () => {
    const { app, add, code, link } = await makeApp();
    const aton = await add("Aton", "abuja");
    const c = await code(aton.siteId);
    expect(c).toMatch(/^\d{6}$/);
    const res = await link(ATON, c);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ linked: true, site: { siteId: "abuja-001", linked: true } });
    expect((await link(NGOZI, c)).statusCode).toBe(400); // single use
    const me = await app.inject({ method: "GET", url: "/me/system", headers: as(ATON) });
    expect(me.json().site.customer.name).toBe("Aton");
  });

  it("rejects expired codes and locks out after 5 wrong guesses", async () => {
    const { add, code, link, tick } = await makeApp();
    const aton = await add("Aton", "abuja");
    const c = await code(aton.siteId);
    tick(11 * 60);
    expect((await link(ATON, c)).json().error).toBe("invalid_code");

    const fresh = await code(aton.siteId);
    const wrong = fresh === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) expect((await link(NGOZI, wrong)).statusCode).toBe(400); // 5 failures
    expect((await link(NGOZI, fresh)).statusCode).toBe(429); // locked even with the right code
    tick(11 * 60);
    const again = await code(aton.siteId);
    expect((await link(NGOZI, again)).statusCode).toBe(200); // lockout expires
  });

  it("issuing a new code replaces the old one", async () => {
    const { add, code, link } = await makeApp();
    const aton = await add("Aton", "abuja");
    const first = await code(aton.siteId);
    const second = await code(aton.siteId);
    if (first !== second) expect((await link(ATON, first)).statusCode).toBe(400);
    expect((await link(ATON, second)).statusCode).toBe(200);
  });

  it("an account controls one site: linking again moves it, and it can unlink", async () => {
    const { app, add, code, link } = await makeApp();
    const aton = await add("Aton", "abuja");
    const second = await add("Aton shop", "abuja");
    await link(ATON, await code(aton.siteId));
    await link(ATON, await code(second.siteId));
    expect((await app.inject({ method: "GET", url: "/me/system", headers: as(ATON) })).json().site.siteId).toBe("abuja-002");
    const sites = (await app.inject({ method: "GET", url: "/sites" })).json().sites;
    expect(sites.find((s: { siteId: string }) => s.siteId === "abuja-001").linked).toBe(false);
    expect((await app.inject({ method: "DELETE", url: "/me/link", headers: as(ATON) })).json()).toMatchObject({ unlinked: true });
    expect((await app.inject({ method: "GET", url: "/me/system", headers: as(ATON) })).statusCode).toBe(403);
  });
});

describe("isolation: a chat account only ever reaches its own site", () => {
  it("never exposes chat ids on public reads", async () => {
    const { app, add, code, link, telemetry } = await makeApp();
    const aton = await add("Aton", "abuja");
    await link(ATON, await code(aton.siteId));
    await telemetry(aton.siteId);
    for (const url of ["/sites", "/sites/abuja-001/live"]) {
      const body = (await app.inject({ method: "GET", url })).body;
      expect(body).not.toContain("1001");
      expect(body).not.toContain("owners");
    }
  });

  it("unlinked accounts get not_linked; there is no way to name another site", async () => {
    const { app, add, code, link, telemetry } = await makeApp();
    const aton = await add("Aton", "abuja");
    await add("Ngozi", "lagos");
    await link(ATON, await code(aton.siteId));
    await telemetry(aton.siteId, [1, 1, 1, 0]);
    const res = await app.inject({ method: "POST", url: "/me/appliances", headers: as(NGOZI), payload: { appliance: "fridge", on: false } });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("not_linked");
    // A smuggled siteId is stripped by the schema: the request still acts as Ngozi, who isn't linked.
    const sneaky = await app.inject({
      method: "POST",
      url: "/me/appliances",
      headers: as(NGOZI),
      payload: { appliance: "fridge", on: false, siteId: "abuja-001" },
    });
    expect(sneaky.statusCode).toBe(403);
    expect(sneaky.json().error).toBe("not_linked");
    // Aton's device got nothing.
    expect((await telemetry(aton.siteId)).json().commands).toEqual([]);
  });

  it("needs the API token, a well-formed requester, and remote control enabled", async () => {
    const { app } = await makeApp();
    expect((await app.inject({ method: "GET", url: "/me/system", headers: { "x-sunshine-requester": ATON } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/me/system", headers: auth })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/me/system", headers: as("telegram:1 OR 1=1") })).statusCode).toBe(400);
    const open = await makeApp({ apiToken: "" });
    const res = await open.app.inject({ method: "GET", url: "/me/system", headers: { "x-sunshine-requester": ATON } });
    expect(res.statusCode).toBe(503); // no token = no remote control, even in dev
  });
});

describe("switching appliances remotely", () => {
  async function linkedAton() {
    const t = await makeApp();
    const aton = await t.add("Aton", "abuja");
    await t.link(ATON, await t.code(aton.siteId));
    return { ...t, siteId: aton.siteId as string };
  }

  it("queues a command that rides back on the device's next telemetry post, once", async () => {
    const { app, telemetry, siteId } = await linkedAton();
    await telemetry(siteId, [1, 1, 1, 0]);
    const res = await app.inject({ method: "POST", url: "/me/appliances", headers: as(ATON), payload: { appliance: "the AC", on: true } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ queued: true, appliance: "ac", alreadyInState: false, command: { index: 3, name: "ac", on: true } });
    const next = (await telemetry(siteId, [1, 1, 1, 0])).json();
    expect(next.commands).toHaveLength(1);
    expect(next.commands[0]).toMatchObject({ type: "appliance", index: 3, on: true });
    expect((await telemetry(siteId, [1, 1, 1, 1])).json().commands).toEqual([]); // delivered once
    const me = (await app.inject({ method: "GET", url: "/me/system", headers: as(ATON) })).json();
    expect(me.appliances.map((a: { name: string; on: boolean }) => [a.name, a.on])).toEqual([
      ["fridge", true],
      ["fans", true],
      ["tv", true],
      ["ac", true],
    ]);
  });

  it("a newer command for the same appliance replaces an undelivered one", async () => {
    const { app, telemetry, siteId } = await linkedAton();
    await telemetry(siteId, [1, 1, 1, 0]);
    const send = (on: boolean) => app.inject({ method: "POST", url: "/me/appliances", headers: as(ATON), payload: { appliance: "fridge", on } });
    await send(false);
    await send(true);
    const { commands } = (await telemetry(siteId)).json();
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ name: "fridge", on: true });
  });

  it("explains unknown appliances and offline devices instead of queueing", async () => {
    const { app, telemetry, siteId, tick } = await linkedAton();
    await telemetry(siteId);
    const unknown = await app.inject({ method: "POST", url: "/me/appliances", headers: as(ATON), payload: { appliance: "jacuzzi", on: true } });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().message).toMatch(/fridge, fans, tv, ac/);
    tick(31); // offline after 30 s without readings
    const offline = await app.inject({ method: "POST", url: "/me/appliances", headers: as(ATON), payload: { appliance: "fridge", on: false } });
    expect(offline.statusCode).toBe(409);
    expect(offline.json().error).toBe("device_offline");
  });

  it("drops commands the device never picked up", async () => {
    const { app, telemetry, siteId, tick } = await linkedAton();
    await telemetry(siteId);
    await app.inject({ method: "POST", url: "/me/appliances", headers: as(ATON), payload: { appliance: "tv", on: false } });
    tick(61);
    expect((await telemetry(siteId)).json().commands).toEqual([]);
  });
});

describe("admin switch (API token, any site)", () => {
  it("queues for the named site, and still needs the token", async () => {
    const { app, add, telemetry } = await makeApp();
    const aton = await add("Aton", "abuja");
    await telemetry(aton.siteId, [1, 1, 1, 0]);
    const noToken = await app.inject({ method: "POST", url: `/sites/${aton.siteId}/appliances`, payload: { appliance: "fans", on: false } });
    expect(noToken.statusCode).toBe(401);
    const res = await app.inject({ method: "POST", url: `/sites/${aton.siteId}/appliances`, headers: auth, payload: { appliance: "fans", on: false } });
    expect(res.json()).toMatchObject({ queued: true, command: { index: 1, on: false } });
    expect((await telemetry(aton.siteId)).json().commands[0]).toMatchObject({ name: "fans", on: false });
  });
});

describe("appliance list and names", () => {
  it("uses the quoted loads (max 5) or a generic home, in a fixed order", () => {
    expect(controllableAppliances().map((a) => a.name)).toEqual(["fridge", "fans", "tv", "ac"]);
    const quoted = controllableAppliances([
      { name: "Lights", watts: 10, count: 8 },
      { name: "fridge", watts: 150 },
    ]);
    expect(quoted).toEqual([
      { index: 0, name: "lights", label: "8× lights", watts: 80, defaultOn: true },
      { index: 1, name: "fridge", label: "fridge", watts: 150, defaultOn: true },
    ]);
  });

  it("matches what people type", () => {
    const list = controllableAppliances([
      { name: "lights", watts: 10, count: 8 },
      { name: "ac", watts: 900, count: 2 },
    ]);
    expect(findAppliance(list, "the lights")?.index).toBe(0);
    expect(findAppliance(list, "ACs")?.index).toBe(1);
    expect(findAppliance(list, "2× ac")?.index).toBe(1);
    expect(findAppliance(list, "Light")?.index).toBe(0);
    expect(findAppliance(list, "pool pump")).toBeUndefined();
  });

  it("parses the requester header strictly", () => {
    expect(parseRequester("telegram:123456789")).toEqual({ channel: "telegram", senderId: "123456789" });
    expect(parseRequester("telegram:")).toBeUndefined();
    expect(parseRequester("123")).toBeUndefined();
    expect(parseRequester(["telegram:1"])).toBeUndefined();
  });
});

describe("/me/agreement and the write stubs (step 2.4)", () => {
  it("returns only the requester's own loan; unlinked accounts get not_linked", async () => {
    const { app, add, code, link } = await makeApp();
    const aton = await add("Aton", "abuja");
    await add("Ngozi", "lagos");
    await link(ATON, await code(aton.siteId));
    const mine = await app.inject({ method: "GET", url: "/me/agreement", headers: as(ATON) });
    expect(mine.statusCode).toBe(200);
    expect(mine.json().agreement).toMatchObject({ agreementId: "AG-abuja-001", customerName: "Aton" });
    const other = await app.inject({ method: "GET", url: "/me/agreement", headers: as(NGOZI) });
    expect(other.statusCode).toBe(403);
    expect(other.json().error).toBe("not_linked");
    // A query string can't redirect it to someone else's loan.
    const sneaky = await app.inject({ method: "GET", url: "/me/agreement?siteId=lagos-001", headers: as(ATON) });
    expect(sneaky.json().agreement.agreementId).toBe("AG-abuja-001");
  });

  it("/me/system carries this month's performance", async () => {
    const { app, add, code, link, telemetry } = await makeApp();
    const aton = await add("Aton", "abuja");
    await link(ATON, await code(aton.siteId));
    await telemetry(aton.siteId);
    const me = (await app.inject({ method: "GET", url: "/me/system", headers: as(ATON) })).json();
    expect(me.performance).toMatchObject({ W: 1 });
  });

  it("write routes validate their bodies; those not built answer 501 with a sentence to relay", async () => {
    const { app } = await makeApp();
    const addr = "0x" + "ab".repeat(20);
    const post = (url: string, payload: unknown) => app.inject({ method: "POST", url, headers: as(ATON), payload: payload as object });
    for (const [url, body] of [
      ["/agreements/AG-abuja-001/propose-approval", { reasoning: "Deposit received, within caps." }],
      ["/pool/withdraw-request", { address: addr, amountUsd: 500 }],
    ] as const) {
      const res = await post(url, body);
      expect(res.statusCode, url).toBe(501);
      expect(res.json().message, url).toMatch(/isn't available yet/);
    }
    // On chain since 3.6 (test/chain.test.ts); without a chain they say so and change nothing.
    expect((await post("/pool/admit", { address: addr, amountUsd: 10_000 })).json().error).toBe("chain_off");
    expect((await post("/agreements", { quoteId: "Q-1", borrowerAddress: addr })).statusCode).toBe(404); // not this chat's quote
    expect((await post("/pool/admit", { address: "0x123", amountUsd: 10_000 })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/pool/admit", payload: { address: addr, amountUsd: 10_000 } })).statusCode).toBe(401);
  });
});
