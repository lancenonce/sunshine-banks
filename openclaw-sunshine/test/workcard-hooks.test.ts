import { describe, expect, it, vi } from "vitest";
import { SunshineApiError, type SunshineClient } from "../src/client.js";
import { CallOwners, createWorkCardHandlers, requesterOf, stampOwners, type NoticeRuntime, type TelegramTapCtx } from "../src/workcard-hooks.js";
import type { WorkCard } from "../src/workcards.js";

const quoteDetails = {
  ok: true,
  quoteId: "Q-abc-1234",
  result: {
    quoteId: "Q-abc-1234",
    quote: {
      status: "ok",
      formulaVersion: "pricing-0.2.0",
      currency: "NGN",
      math: [{ label: "Payment (I)", value: "₦138,800" }],
      offer: { kwp: 2, batteryKwh: 5, price: { installmentLocal: 138_800 }, affordability: { capLocal: 157_500 } },
    },
  },
};

const card: WorkCard = {
  cardId: "WC-1-abcd",
  createdAt: "2026-12-05T10:00:00.000Z",
  hash: "ab".repeat(32),
  tool: "sunshine_quote",
  title: "Quoted 2 kWp + 5 kWh",
  math: [{ label: "Payment (I)", value: "₦138,800" }],
  inputs: { market: "NG" },
  refs: { quoteId: "Q-abc-1234" },
};

function setup(over: Partial<Record<"saveWorkCard" | "workCard" | "recentWorkCards", unknown>> = {}) {
  const client = {
    saveWorkCard: vi.fn(async () => card),
    workCard: vi.fn(async () => card),
    recentWorkCards: vi.fn(async () => ({ cards: [card] })),
    ...over,
  } as unknown as SunshineClient & Record<string, ReturnType<typeof vi.fn>>;
  const runtime = {
    captureSessionGeneration: vi.fn(async () => ({ sessionId: "s1" })),
    postSessionNotice: vi.fn(async () => ({ status: "posted" })),
  };
  const log = { warn: vi.fn() };
  const h = createWorkCardHandlers({ client, runtime: runtime as unknown as NoticeRuntime, log });
  return { h, client, runtime, log };
}

const ctx = { agentId: "borrower", sessionKey: "k", sessionId: "s1", toolCallId: "tc1", requester: { channel: "telegram", senderId: "42" } };

function tap(payload: string, senderId = "42") {
  const respond = { reply: vi.fn(async () => {}), editMessage: vi.fn(async () => {}) };
  return { t: { senderId, callback: { payload }, respond } as TelegramTapCtx, respond };
}

describe("work card hook", () => {
  it("stores the card for the trusted requester and posts it with Show math / Why? buttons", async () => {
    const { h, client, runtime } = setup();
    await h.afterToolCall({ toolName: "sunshine_quote", params: { market: "NG" }, result: { details: quoteDetails } }, ctx);
    expect(client.saveWorkCard).toHaveBeenCalledWith(expect.objectContaining({ tool: "sunshine_quote" }), "telegram:42");
    const posted = runtime.postSessionNotice.mock.calls[0]![0] as any;
    expect(posted.idempotencyKey).toBe("wcard:tc1");
    expect(posted.notice.text).toBe("🧾 Quoted 2 kWp + 5 kWh");
    const btns = posted.notice.presentation.blocks[1].buttons.map((b: any) => b.action.value);
    expect(btns).toEqual(["wcard:math:WC-1-abcd", "wcard:why:WC-1-abcd"]);
    for (const v of btns) expect(Buffer.byteLength(v)).toBeLessThanOrEqual(62); // Telegram callback_data limit
  });

  it("hook ctx without a requester (as on the live gateway): the owner comes from the tool's verified sender", async () => {
    const owners = new CallOwners();
    const client = { saveWorkCard: vi.fn(async () => card) } as unknown as SunshineClient;
    const runtime = { captureSessionGeneration: vi.fn(async () => ({ sessionId: "s1" })), postSessionNotice: vi.fn(async () => ({ status: "posted" })) };
    const h = createWorkCardHandlers({ client, runtime: runtime as unknown as NoticeRuntime, log: { warn: vi.fn() }, owners });
    const tool = { name: "sunshine_quote", execute: vi.fn(async () => ({ content: [], details: quoteDetails })) };
    const [stamped] = stampOwners([tool], { requesterSenderId: "42", messageChannel: "telegram" }, owners);
    await stamped!.execute("tc9" as never);
    await h.afterToolCall(
      { toolName: "sunshine_quote", toolCallId: "tc9", params: {}, result: { details: quoteDetails } },
      { agentId: "borrower", sessionKey: "k", sessionId: "s1" },
    );
    expect(client.saveWorkCard).toHaveBeenCalledWith(expect.anything(), "telegram:42");
    expect(owners.take("tc9")).toBeUndefined(); // consumed
  });

  it("nothing for failed calls, other plugins' tools, or tools without a card", async () => {
    const { h, client } = setup();
    await h.afterToolCall({ toolName: "sunshine_quote", params: {}, error: "boom" }, ctx);
    await h.afterToolCall({ toolName: "web_search", params: {}, result: { details: quoteDetails } }, ctx);
    await h.afterToolCall({ toolName: "sunshine_my_system", params: {}, result: { details: { ok: true } } }, ctx);
    expect(client.saveWorkCard).not.toHaveBeenCalled();
  });

  it("doesn't post into a session that moved on, and never throws", async () => {
    const { h, runtime, log } = setup();
    runtime.captureSessionGeneration.mockResolvedValueOnce({ sessionId: "other" });
    await h.afterToolCall({ toolName: "sunshine_quote", params: {}, result: { details: quoteDetails } }, ctx);
    expect(runtime.postSessionNotice).not.toHaveBeenCalled();

    const bad = setup({ saveWorkCard: vi.fn(async () => Promise.reject(new Error("api down"))) });
    await expect(bad.h.afterToolCall({ toolName: "sunshine_quote", params: {}, result: { details: quoteDetails } }, ctx)).resolves.toBeUndefined();
    expect(bad.log.warn).toHaveBeenCalledWith(expect.stringContaining("api down"));
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe("card buttons", () => {
  it("Show math edits the card open; Hide collapses it; Why? replies", async () => {
    const { h, client } = setup();
    const a = tap("math:WC-1-abcd");
    expect(await h.onTelegramTap(a.t)).toEqual({ handled: true });
    expect(client.workCard).toHaveBeenCalledWith("WC-1-abcd", "telegram:42");
    const opened = a.respond.editMessage.mock.calls[0]![0] as any;
    expect(opened.text).toContain("Payment (I)");
    expect(opened.buttons[0].map((b: any) => b.callback_data)).toEqual(["wcard:hide:WC-1-abcd", "wcard:why:WC-1-abcd"]);

    const b = tap("hide:WC-1-abcd");
    await h.onTelegramTap(b.t);
    expect((b.respond.editMessage.mock.calls[0]![0] as any).text).toBe("🧾 Quoted 2 kWp + 5 kWh");

    const c = tap("why:WC-1-abcd");
    await h.onTelegramTap(c.t);
    expect((c.respond.reply.mock.calls[0]![0] as any).text).toMatch(/^Why: Quoted[\s\S]*market: NG[\s\S]*not the assistant/);
  });

  it("someone else's card: the API's 404 becomes a polite refusal, no edit", async () => {
    const { h } = setup({ workCard: vi.fn(async () => Promise.reject(new SunshineApiError("nope", 404, "not_found"))) });
    const a = tap("math:WC-1-abcd", "99");
    await h.onTelegramTap(a.t);
    expect(a.respond.editMessage).not.toHaveBeenCalled();
    expect((a.respond.reply.mock.calls[0]![0] as any).text).toContain("couldn't find");
  });

  it("ignores unknown actions", async () => {
    const { h } = setup();
    expect(await h.onTelegramTap(tap("delete:WC-1").t)).toEqual({ handled: false });
    expect(await h.onTelegramTap(tap("math").t)).toEqual({ handled: false });
  });
});

describe("/why", () => {
  it("no argument: the latest card; with an id: that card or quote", async () => {
    const { h, client } = setup();
    expect((await h.whyCommand({ channel: "telegram", senderId: "42" })).text).toMatch(/^Why: Quoted/);
    await h.whyCommand({ channel: "telegram", senderId: "42", args: " Q-abc-1234 extra" });
    expect(client.workCard).toHaveBeenCalledWith("Q-abc-1234", "telegram:42");
  });

  it("nothing yet, and no sender", async () => {
    const { h } = setup({ recentWorkCards: vi.fn(async () => ({ cards: [] })) });
    expect((await h.whyCommand({ channel: "telegram", senderId: "42" })).text).toContain("No decisions");
    expect((await h.whyCommand({ channel: "telegram", args: "WC-1" })).text).toContain("can't tell who");
  });

  it("requester format matches the remote tools", () => {
    expect(requesterOf({ channel: "Telegram", senderId: " 42 " })).toBe("telegram:42");
    expect(requesterOf({ channel: "telegram" })).toBeUndefined();
  });
});
