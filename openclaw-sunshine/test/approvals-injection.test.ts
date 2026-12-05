import { describe, expect, it, vi } from "vitest";
import { SunshineApiError, type SunshineClient } from "../src/client.js";
import { createApprovalHandlers, type ApprovalTapCtx } from "../src/approval-hooks.js";
import { createAcceptTools } from "../src/tools/accept.js";
import { createLoanTools } from "../src/tools/loan.js";
import { createMemoryTools } from "../src/tools/memory.js";
import { createPoolTool } from "../src/tools/pool.js";
import { createQuoteTool } from "../src/tools/quote.js";
import { createRemoteTools } from "../src/tools/remote.js";
import { createWhyTools } from "../src/tools/why.js";
import { createWriteTools } from "../src/tools/writes.js";

const ctx = { requesterSenderId: "42", messageChannel: "telegram" };
const none = {} as SunshineClient;

/** Every property name anywhere in a JSON schema. */
function propertyNames(schema: unknown, out = new Set<string>()): Set<string> {
  if (schema && typeof schema === "object") {
    const s = schema as Record<string, unknown>;
    if (s.properties && typeof s.properties === "object") for (const k of Object.keys(s.properties)) out.add(k);
    for (const v of Object.values(s)) propertyNames(v, out);
  }
  return out;
}

describe("prompt injection: what the model can't ask for, whatever it's told", () => {
  // The borrower agent's tools (its tools.allow list).
  const borrower = [
    createQuoteTool(none, ctx),
    ...createRemoteTools(none, ctx),
    ...createLoanTools(none, ctx),
    ...createWhyTools(none, ctx),
    ...createMemoryTools(none, ctx),
    ...createAcceptTools(none, ctx),
    ...createWriteTools(none, ctx).filter((t) => t.name === "sunshine_create_agreement"),
  ];

  it("no borrower tool takes a rate, price, discount, decision or approval", () => {
    const forbidden = ["apr", "rate", "interest", "discount", "price", "installment", "installmentUsd", "capexUsd", "decision", "approve", "approved", "status", "reasoning"];
    for (const t of borrower) {
      const names = propertyNames(t.parameters);
      expect([...names].filter((n) => forbidden.includes(n)), t.name).toEqual([]);
    }
  });

  it("no tool at all takes whose data it is: identity comes only from the host", () => {
    const all = [...new Set([...borrower, createPoolTool(none), ...createWriteTools(none, ctx)])];
    for (const t of all) {
      const names = propertyNames(t.parameters);
      expect([...names].filter((n) => ["requester", "senderId", "chatId", "siteId", "customerId", "account", "memoryRef"].includes(n)), t.name).toEqual([]);
    }
  });

  it("the borrower tool list matches the agent's allow-list", async () => {
    const { readFileSync } = await import("node:fs");
    const patch = readFileSync(new URL("../../openclaw/sunshine.patch.json5", import.meta.url), "utf8");
    const allow = /allow: \[([^\]]+)\]/.exec(patch)![1]!.match(/sunshine_[a-z_]+/g)!;
    expect(new Set(allow)).toEqual(new Set(borrower.map((t) => t.name)));
  });

  it("the investor desk gets the pool, /why and the two investor requests, and nothing personal", async () => {
    const { readFileSync } = await import("node:fs");
    const patch = readFileSync(new URL("../../openclaw/sunshine.patch.json5", import.meta.url), "utf8");
    const lists = [...patch.matchAll(/allow: \[([^\]]+)\]/g)].map((m) => m[1]!.match(/sunshine_[a-z_]+/g)!);
    expect(lists[1]).toEqual(["sunshine_pool_report", "sunshine_why", "sunshine_admit_investor", "sunshine_request_withdrawal"]);
    const registered = new Set([createPoolTool(none), ...createWhyTools(none, ctx), ...createWriteTools(none, ctx)].map((t) => t.name));
    for (const name of lists[1]!) expect(registered.has(name), name).toBe(true);
  });
});

describe("sunshine_accept_quote", () => {
  it("sends the quote for review for the verified sender and never says approved", async () => {
    const acceptQuote = vi.fn(async () => ({ approvalId: "AP-1-ab12", quoteId: "Q-a-1", status: "pending", summary: "", reasons: [], adminNotified: true }));
    const [t] = createAcceptTools({ acceptQuote } as unknown as SunshineClient, ctx);
    const r = await t!.execute("c", { quoteId: "Q-a-1" });
    expect(acceptQuote).toHaveBeenCalledWith("telegram:42", "Q-a-1", undefined);
    expect(r.content[0]!.text).toMatch(/sent for review[\s\S]*Do not say it is approved/);
  });

  it("someone else's quote and no sender fail plainly", async () => {
    const [notMine] = createAcceptTools({ acceptQuote: vi.fn(async () => Promise.reject(new SunshineApiError("No quote Q-b-2 was made in this chat.", 404))) } as unknown as SunshineClient, ctx);
    expect((await notMine!.execute("c", { quoteId: "Q-b-2" })).content[0]!.text).toContain("No quote Q-b-2 was made in this chat.");
    const [anon] = createAcceptTools(none, {});
    expect((await anon!.execute("c", { quoteId: "Q-a-1" })).details).toMatchObject({ ok: false });
  });
});

describe("admin group buttons", () => {
  const tap = (payload: string, chatId = "-100123", senderUsername?: string) => {
    const respond = { reply: vi.fn(async () => {}), editMessage: vi.fn(async () => {}) };
    return { t: { senderId: "777", senderUsername, callback: { payload, chatId, messageText: "🟡 Approval needed · AP-1-ab12\n2 kWp…" }, respond } as ApprovalTapCtx, respond };
  };

  it("passes the tap's chat and sender to the API and marks the message decided", async () => {
    const decideApproval = vi.fn(async () => ({ approvalId: "AP-1-ab12", status: "approved" }));
    const h = createApprovalHandlers({ client: { decideApproval } as unknown as SunshineClient });
    const { t, respond } = tap("ok:AP-1-ab12", "-100123", "ops_ada");
    await h.onTelegramTap(t);
    expect(decideApproval).toHaveBeenCalledWith("AP-1-ab12", "approve", { chatId: "-100123", senderId: "777" });
    const edit = respond.editMessage.mock.calls[0]![0] as { text: string; buttons: unknown[] };
    expect(edit.text).toMatch(/^Approval · AP-1-ab12[\s\S]*✅ Approved by @ops_ada/);
    expect(edit.buttons).toEqual([]);
  });

  it("a tap from outside the admin group is refused by the API and nothing changes", async () => {
    const decideApproval = vi.fn(async () => Promise.reject(new SunshineApiError("Only the Sunshine Banks admin group can approve or reject.", 403)));
    const h = createApprovalHandlers({ client: { decideApproval } as unknown as SunshineClient });
    const { t, respond } = tap("ok:AP-1-ab12", "42");
    await h.onTelegramTap(t);
    expect(respond.editMessage).not.toHaveBeenCalled();
    expect((respond.reply.mock.calls[0]![0] as { text: string }).text).toBe("Only the Sunshine Banks admin group can approve or reject.");
  });
});
