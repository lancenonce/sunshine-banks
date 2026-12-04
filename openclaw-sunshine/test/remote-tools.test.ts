import { describe, expect, it } from "vitest";
import { Value } from "typebox/value";
import { SunshineClient, type FetchLike, type MySystem } from "../src/client.js";
import { LinkParams, SetApplianceParams, createRemoteTools, requesterFrom, systemText } from "../src/tools/remote.js";

interface Call {
  url: string;
  init: RequestInit;
}

function fakeApi(status: number, body: unknown, calls: Call[] = []): FetchLike {
  return async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
}

const client = (fetchImpl: FetchLike) => new SunshineClient({ apiBaseUrl: "http://api.test", apiToken: "tok" }, fetchImpl);
const TELEGRAM_ATON = { requesterSenderId: "1001", messageChannel: "telegram" };
const byName = (tools: ReturnType<typeof createRemoteTools>, name: string) => tools.find((t) => t.name === name)!;
const header = (c: Call, h: string) => (c.init.headers as Record<string, string>)[h];

const system: MySystem = {
  site: { siteId: "abuja-001", customer: { name: "Aton" }, city: "Abuja", kwp: 2.5, batteryKwh: 8, economics: { currencySymbol: "₦", paymentLocal: 156201 } },
  online: true,
  last: { pW: 1912, cW: 380, gW: 0, bW: 1532, soc: 52.4, receivedAt: 1_796_400_000 },
  appliances: [
    { index: 0, name: "fridge", label: "fridge", watts: 150, on: true },
    { index: 3, name: "ac", label: "ac", watts: 900, on: false },
  ],
  today: { whProduced: 400, whFromSolar: 120, savedLocal: 85 },
  month: { sunIndex: 1, savedLocal: 93100, paymentLocal: 156201, expectedSavingLocal: 186030, startsAt: 0, endsAt: 60 },
  lastMonth: { sunIndex: 0.98, savedLocal: 182000, paymentLocal: 156201, coverage: 1 },
};

describe("requester identity comes only from the host context", () => {
  it("builds <channel>:<senderId> from the trusted context", () => {
    expect(requesterFrom(TELEGRAM_ATON)).toBe("telegram:1001");
    expect(requesterFrom({ requesterSenderId: "  42 " })).toBe("chat:42");
    expect(requesterFrom({ messageChannel: "telegram" })).toBeUndefined();
  });

  it("sends the context's sender as the requester header, with the API token", async () => {
    const calls: Call[] = [];
    const tools = createRemoteTools(client(fakeApi(200, system, calls)), TELEGRAM_ATON);
    await byName(tools, "sunshine_my_system").execute("t1", {});
    expect(calls[0]!.url).toBe("http://api.test/me/system");
    expect(header(calls[0]!, "x-sunshine-requester")).toBe("telegram:1001");
    expect(header(calls[0]!, "authorization")).toBe("Bearer tok");
  });

  it("no tool accepts a site, customer or account: the schemas reject them", () => {
    expect(Value.Check(SetApplianceParams, { appliance: "ac", on: true })).toBe(true);
    expect(Value.Check(SetApplianceParams, { appliance: "ac", on: true, siteId: "lagos-001" })).toBe(false);
    expect(Value.Check(SetApplianceParams, { appliance: "ac", on: true, requester: "telegram:2002" })).toBe(false);
    expect(Value.Check(LinkParams, { code: "123456" })).toBe(true);
    expect(Value.Check(LinkParams, { code: "12345" })).toBe(false);
    expect(Value.Check(LinkParams, { code: "123456", senderId: "2002" })).toBe(false);
  });

  it("refuses without calling the API when the host gave no verified sender", async () => {
    const calls: Call[] = [];
    const tools = createRemoteTools(client(fakeApi(200, system, calls)), { messageChannel: "telegram" });
    for (const t of tools) {
      const r = await t.execute("t", t.name === "sunshine_link_system" ? { code: "123456" } : { appliance: "ac", on: true });
      expect(r.details).toMatchObject({ ok: false });
    }
    expect(calls).toHaveLength(0);
  });
});

describe("tool behaviour", () => {
  it("links with the code and confirms whose system it is", async () => {
    const calls: Call[] = [];
    const tools = createRemoteTools(
      client(fakeApi(200, { linked: true, site: { siteId: "abuja-001", customer: { name: "Aton" }, city: "Abuja" } }, calls)),
      TELEGRAM_ATON,
    );
    const r = await byName(tools, "sunshine_link_system").execute("t", { code: " 482913 " });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ code: "482913" });
    expect(r.content[0]!.text).toMatch(/Linked to Aton's system in Abuja/);
  });

  it("relays the API's own words for not-linked, wrong code and offline", async () => {
    const notLinked = createRemoteTools(
      client(fakeApi(403, { error: "not_linked", message: "This chat account isn't linked to a solar system yet." })),
      TELEGRAM_ATON,
    );
    const r1 = await byName(notLinked, "sunshine_my_system").execute("t", {});
    expect(r1.content[0]!.text).toMatch(/isn't linked.*6-digit link code.*sunshine_link_system/s);

    const offline = createRemoteTools(
      client(fakeApi(409, { error: "device_offline", message: "Your system's meter is offline right now" })),
      TELEGRAM_ATON,
    );
    const r2 = await byName(offline, "sunshine_set_appliance").execute("t", { appliance: "ac", on: true });
    expect(r2.content[0]!.text).toMatch(/meter is offline/);
    expect(r2.details).toMatchObject({ ok: false });
  });

  it("switches an appliance and says when it was already in that state", async () => {
    const calls: Call[] = [];
    const tools = createRemoteTools(
      client(fakeApi(200, { queued: true, appliance: "ac", alreadyInState: false, message: "ac will switch on within a few seconds." }, calls)),
      TELEGRAM_ATON,
    );
    const r = await byName(tools, "sunshine_set_appliance").execute("t", { appliance: "the AC", on: true });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ appliance: "the AC", on: true });
    expect(r.content[0]!.text).toMatch(/ac will switch on/);
  });

  it("summarises the system with the API's numbers only", () => {
    const text = systemText(system);
    expect(text).toContain("Aton's system (Abuja, 2.5 kWp + 8 kWh battery): online.");
    expect(text).toContain("solar 1.9 kW, home using 380 W, battery 52% (charging 1.5 kW), grid not used");
    expect(text).toContain("Appliances: fridge on, ac off.");
    expect(text).toContain("saved ₦93,100 of the ₦156,201 payment, sun 100% of normal");
    expect(text).toContain("Last month: saved ₦182,000 vs ₦156,201 payment (covered).");
  });
});

describe("no panel connected", () => {
  it("says solar isn't measured instead of reporting 0 W", () => {
    const text = systemText({ ...system, panel: "missing", last: { ...system.last!, pW: 0 } });
    expect(text).toContain("solar not measured (no panel connected)");
    expect(text).toMatch(/solar panel isn't connected/);
    expect(text).not.toMatch(/solar 0 W/);
  });
});
