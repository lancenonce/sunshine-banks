import { describe, expect, it, vi } from "vitest";
import { SunshineApiError, type SunshineClient } from "../src/client.js";
import { factsFromQuote, quoteFromFacts, type MemoryView } from "../src/memory.js";
import { createMemoryHandlers, type MemoryTapCtx } from "../src/memory-hooks.js";
import { createMemoryTools, MemoryParams } from "../src/tools/memory.js";
import { createQuoteTool, QuoteParams } from "../src/tools/quote.js";
import type { NoticeRuntime } from "../src/workcard-hooks.js";

const ctx = { requesterSenderId: "42", messageChannel: "telegram" };
const facts = { market: "NG" as const, city: "Lagos", gridSpendLocalPerMonth: 25_000, generatorFuelLocalPerWeek: 15_000, loads: [{ name: "fridge" }], wantsBattery: true };
const view = (version: number, f = facts): MemoryView => ({
  version,
  memoryRef: `v${version}-abcdef12`,
  hash: "ab".repeat(32),
  updatedAt: "2026-12-05T10:00:00.000Z",
  markdown: "# Sunshine Banks memory\n\n## Pricing facts\n- Grid spend: ₦25,000 / month (self-reported)\n",
  body: { facts: f, prefs: {} },
});
const quoteResult = {
  quoteId: "Q-new-0001",
  createdAt: "",
  location: { lat: 6.5, lon: 3.4, city: "Lagos" },
  climatology: { source: "NASA POWER" },
  quote: {
    status: "ok",
    formulaVersion: "pricing-0.2.0",
    currency: "NGN",
    fxLocalPerUsd: 1500,
    summaryText: "2 kWp + 5 kWh for ₦150,000/month",
    adjustments: [],
    suggestBattery: false,
    math: [],
    apr: { apr: 0.26 },
    offer: { stage: "s", kwp: 2, batteryKwh: 5, tenorMonths: 36, depositShare: 0.15, price: { installmentLocal: 150_000 }, affordability: { capLocal: 160_000, passes: true } },
  },
};

describe("memory ↔ quote", () => {
  it("quote inputs become memory facts and back", () => {
    const req = { ...facts, outageHoursPerDay: 8 };
    expect(quoteFromFacts(factsFromQuote(req), "v3-abcdef12")).toEqual({ ...req, memoryRef: "v3-abcdef12" });
    expect(quoteFromFacts({ market: "NG" }, null)).toBeNull(); // not enough to price
  });

  it("the model can't set memoryRef; the quote tool records facts and cites the memory version itself", async () => {
    expect(Object.keys(QuoteParams.properties)).not.toContain("memoryRef");
    const client = { recordMemory: vi.fn(async () => view(4)), quote: vi.fn(async () => quoteResult) };
    await createQuoteTool(client as unknown as SunshineClient, ctx).execute("c", facts);
    expect(client.recordMemory).toHaveBeenCalledWith("telegram:42", facts, undefined);
    expect(client.quote).toHaveBeenCalledWith({ ...facts, memoryRef: "v4-abcdef12" }, undefined);
  });

  it("memory being down never blocks a quote; no sender means no memory write", async () => {
    const down = { recordMemory: vi.fn(async () => Promise.reject(new Error("down"))), quote: vi.fn(async () => quoteResult) };
    expect((await createQuoteTool(down as unknown as SunshineClient, ctx).execute("c", facts)).details).toMatchObject({ ok: true });
    expect(down.quote).toHaveBeenCalledWith(facts, undefined);
    const anon = { recordMemory: vi.fn(), quote: vi.fn(async () => quoteResult) };
    await createQuoteTool(anon as unknown as SunshineClient).execute("c", facts);
    expect(anon.recordMemory).not.toHaveBeenCalled();
  });
});

describe("sunshine_memory", () => {
  it("has no rate, price, person or site fields", () => {
    const all = JSON.stringify(MemoryParams);
    for (const k of ["apr", "rate", "price", "siteId", "senderId", "requester", "memoryRef"]) expect(all).not.toContain(`"${k}"`);
  });

  it("a pricing change is reported as NOT saved and points to the Confirm card", async () => {
    const client = { proposeMemory: vi.fn(async () => ({ status: "pending", pendingId: "MP-x-ab12", fromVersion: 3, diff: ["- Generator fuel: ₦15,000", "+ Generator fuel: ₦40,000"] })) };
    const [tool] = createMemoryTools(client as unknown as SunshineClient, ctx);
    const r = await tool!.execute("c", { action: "update", facts: { generatorFuelLocalPerWeek: 40_000 } });
    expect(client.proposeMemory).toHaveBeenCalledWith("telegram:42", { facts: { generatorFuelLocalPerWeek: 40_000 } }, undefined);
    expect(r.content[0]!.text).toMatch(/NOT saved yet[\s\S]*\+ Generator fuel: ₦40,000[\s\S]*tap Confirm[\s\S]*Do not call sunshine_quote/);
    expect(r.details).toMatchObject({ ok: true, status: "pending", pendingId: "MP-x-ab12" });
  });

  it("preferences save at once; view shows the file; no sender fails", async () => {
    const client = {
      proposeMemory: vi.fn(async () => ({ status: "applied", toVersion: 5, diff: ["+ Payday: day 25 of the month"], pricingChanged: false })),
      memory: vi.fn(async () => view(5)),
    };
    const [tool] = createMemoryTools(client as unknown as SunshineClient, ctx);
    expect((await tool!.execute("c", { action: "update", prefs: { payday: 25 } })).content[0]!.text).toMatch(/^Saved to memory v5/);
    expect((await tool!.execute("c", { action: "view" })).content[0]!.text).toContain("🧠 Your Sunshine Banks memory · v5");
    const [anon] = createMemoryTools(client as unknown as SunshineClient, {});
    expect((await anon!.execute("c", { action: "view" })).details).toMatchObject({ ok: false });
  });
});

function harness(client: Record<string, unknown>) {
  const runtime = { captureSessionGeneration: vi.fn(async () => ({ sessionId: "s1" })), postSessionNotice: vi.fn(async () => ({ status: "posted" })) };
  const h = createMemoryHandlers({ client: client as unknown as SunshineClient, runtime: runtime as unknown as NoticeRuntime, log: { warn: vi.fn() } });
  return { h, runtime };
}
function tap(payload: string) {
  const respond = { reply: vi.fn(async () => {}), editMessage: vi.fn(async () => {}) };
  return { t: { senderId: "42", callback: { payload }, respond } as MemoryTapCtx, respond };
}

describe("memory in chat", () => {
  it("a pending change posts the diff with Confirm / Cancel", async () => {
    const { h, runtime } = harness({});
    await h.afterToolCall(
      { toolName: "sunshine_memory", toolCallId: "tc1", params: {}, result: { details: { ok: true, status: "pending", pendingId: "MP-x-ab12", fromVersion: 3, diff: ["+ Generator fuel: ₦40,000"] } } },
      { agentId: "borrower", sessionKey: "k", sessionId: "s1" },
    );
    const n = runtime.postSessionNotice.mock.calls[0]![0] as any;
    expect(n.notice.text).toMatch(/v3 → v4\), not saved yet[\s\S]*\+ Generator fuel: ₦40,000/);
    expect(n.notice.presentation.blocks[1].buttons.map((b: any) => b.action.value)).toEqual(["mem:ok:MP-x-ab12", "mem:no:MP-x-ab12"]);
  });

  it("Confirm saves, then re-quotes from memory with the new memoryRef and a work card", async () => {
    const client = {
      confirmMemory: vi.fn(async () => ({ status: "applied", toVersion: 4, pricingChanged: true, diff: ["+ Generator fuel: ₦40,000"], changes: [], view: view(4, { ...facts, generatorFuelLocalPerWeek: 40_000 }) })),
      quote: vi.fn(async () => quoteResult),
      saveWorkCard: vi.fn(async (d: object) => ({ ...d, cardId: "WC-9", hash: "cd".repeat(32), createdAt: "" })),
    };
    const { h } = harness(client);
    const { t, respond } = tap("ok:MP-x-ab12");
    await h.onTelegramTap(t);
    expect(client.confirmMemory).toHaveBeenCalledWith("telegram:42", "MP-x-ab12");
    expect((respond.editMessage.mock.calls[0]![0] as any).text).toMatch(/^✓ Saved as memory v4 \(v4-abcdef12\)/);
    expect(client.quote).toHaveBeenCalledWith(expect.objectContaining({ generatorFuelLocalPerWeek: 40_000, memoryRef: "v4-abcdef12" }));
    expect(client.saveWorkCard).toHaveBeenCalledWith(expect.objectContaining({ tool: "sunshine_quote" }), "telegram:42");
    const reply = respond.reply.mock.calls[0]![0] as any;
    expect(reply.text).toMatch(/^New quote from memory v4-abcdef12:[\s\S]*₦150,000\/month[\s\S]*🧾/);
    expect(reply.buttons[0].map((b: any) => b.callback_data)).toEqual(["wcard:math:WC-9", "wcard:why:WC-9"]);
  });

  it("stale or someone else's change: a plain message, nothing saved", async () => {
    const { h } = harness({ confirmMemory: vi.fn(async () => Promise.reject(new SunshineApiError("Your memory changed since this diff was shown.", 409, "stale"))) });
    const { t, respond } = tap("ok:MP-x-ab12");
    await h.onTelegramTap(t);
    expect((respond.reply.mock.calls[0]![0] as any).text).toBe("Your memory changed since this diff was shown.");
    expect(respond.editMessage).not.toHaveBeenCalled();
  });

  it("Cancel, Edit (as if the user typed it), and Forget me needs a second tap", async () => {
    const client = { cancelMemory: vi.fn(async () => ({ status: "cancelled" })), forgetMe: vi.fn(async () => ({ forgotten: true, versions: 4, cards: 2 })) };
    const { h } = harness(client);
    const c = tap("no:MP-x-ab12");
    await h.onTelegramTap(c.t);
    expect((c.respond.editMessage.mock.calls[0]![0] as any).text).toContain("unchanged");
    expect(await h.onTelegramTap(tap("edit:gen").t)).toEqual({ handled: true, submitText: "I want to update my generator fuel spend" });
    const f = tap("forget");
    await h.onTelegramTap(f.t);
    expect(client.forgetMe).not.toHaveBeenCalled();
    expect((f.respond.reply.mock.calls[0]![0] as any).buttons[0][0].callback_data).toBe("mem:forget!");
    const sure = tap("forget!");
    await h.onTelegramTap(sure.t);
    expect(client.forgetMe).toHaveBeenCalledWith("telegram:42");
    expect((sure.respond.editMessage.mock.calls[0]![0] as any).text).toBe("Done. Deleted 4 memory versions and 2 work cards.");
  });

  it("/memory shows the file with Edit, History and Forget buttons", async () => {
    const { h } = harness({ memory: vi.fn(async () => view(4)) });
    const r = (await h.memoryCommand({ channel: "telegram", senderId: "42" })) as any;
    expect(r.text).toContain("🧠 Your Sunshine Banks memory · v4");
    const values = r.presentation.blocks[1].buttons.map((b: any) => b.action.value);
    expect(values).toEqual(["mem:edit:grid", "mem:edit:gen", "mem:edit:apps", "mem:edit:pay", "mem:hist", "mem:forget"]);
    for (const v of values) expect(Buffer.byteLength(v)).toBeLessThanOrEqual(62);
  });
});
