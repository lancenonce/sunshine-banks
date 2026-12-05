import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildServer } from "../src/server.js";
import { MemoryNotifier } from "../src/telegram.js";

const auth = { authorization: "Bearer t" };
const as = (who: string) => ({ ...auth, "x-sunshine-requester": who });
const ADMIN = "-1001234567890";
const ME = "telegram:1001";

async function setup(adminChatId: string | null = ADMIN) {
  const notifier = new MemoryNotifier();
  const { app } = await buildServer({
    env: { port: 0, host: "127.0.0.1", apiToken: "t", dataDir: mkdtempSync(join(tmpdir(), "sunshine-ap-")), offline: true, adminChatId: adminChatId ?? undefined },
    notifier,
  });
  await app.ready();
  const quote = (
    await app.inject({
      method: "POST",
      url: "/quote",
      headers: auth,
      payload: { market: "NG", city: "Lagos", gridSpendLocalPerMonth: 60_000, generatorFuelLocalPerWeek: 30_000, loads: [{ name: "lights", count: 6 }, { name: "fridge" }, { name: "fan", count: 2 }], wantsBattery: true },
    })
  ).json();
  // The plugin stores a work card for the chat that got the quote: that's what makes it "theirs".
  await app.inject({ method: "POST", url: "/workcards", headers: as(ME), payload: { tool: "sunshine_quote", title: "q", math: [], inputs: {}, refs: { quoteId: quote.quoteId } } });
  const accept = (who = ME, id = quote.quoteId) => app.inject({ method: "POST", url: `/me/quotes/${id}/accept`, headers: as(who) });
  const decide = (id: string, decision: string, chatId = ADMIN) =>
    app.inject({ method: "POST", url: `/approvals/${id}/decide`, headers: auth, payload: { decision, chatId, senderId: "777" } });
  return { app, notifier, quote, accept, decide };
}

describe("approvals (step 2.10)", () => {
  it("accepting posts the engine's case to the admin group with Approve / Reject; twice is still one proposal", async () => {
    const s = await setup();
    expect(s.quote.quote.status).toBe("ok");
    const a = (await s.accept()).json();
    expect(a).toMatchObject({ status: "pending", quoteId: s.quote.quoteId, adminNotified: true });
    expect(a.reasons[0]).toMatch(/^Affordability: ₦[\d,]+\/month is within the ₦[\d,]+ cap/);
    const msg = s.notifier.sent[0]!;
    expect(msg.chatId).toBe(ADMIN);
    expect(msg.text).toMatch(/Approval needed · AP-[\s\S]*telegram user …001[\s\S]*Why the engine supports it/);
    expect(msg.text).not.toMatch(/Only a tap/);
    expect(msg.text).not.toContain("1001"); // no chat ids in the admin group
    expect(msg.buttons![0]!.map((b) => b.callback_data)).toEqual([`appr:ok:${a.approvalId}`, `appr:no:${a.approvalId}`]);
    for (const b of msg.buttons![0]!) expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
    expect((await s.accept()).json().approvalId).toBe(a.approvalId);
    expect(s.notifier.sent).toHaveLength(1);
  });

  it("only a quote this chat was given can be accepted", async () => {
    const s = await setup();
    expect((await s.accept("telegram:2002")).statusCode).toBe(404);
    expect((await s.accept(ME, "Q-nope-0000")).statusCode).toBe(404);
    expect((await s.app.inject({ method: "POST", url: `/me/quotes/${s.quote.quoteId}/accept`, headers: auth })).statusCode).toBe(400);
  });

  it("only the admin group decides, once; the borrower hears the outcome", async () => {
    const s = await setup();
    const a = (await s.accept()).json();
    expect((await s.decide(a.approvalId, "approve", "1001")).statusCode).toBe(403); // the borrower's own chat
    const ok = (await s.decide(a.approvalId, "approve")).json();
    expect(ok).toMatchObject({ status: "approved", decidedBy: "telegram:777" });
    expect(s.notifier.sent.at(-1)).toMatchObject({ chatId: "1001" });
    expect(s.notifier.sent.at(-1)!.text).toMatch(/^✅ Good news: your Sunshine Banks quote Q-/);
    expect((await s.decide(a.approvalId, "reject")).statusCode).toBe(409);
    expect((await s.app.inject({ method: "GET", url: "/me/approvals", headers: as(ME) })).json().approvals[0].status).toBe("approved");
    expect((await s.app.inject({ method: "GET", url: "/me/approvals", headers: as("telegram:2002") })).json().approvals).toEqual([]);
  });

  it("without an admin group nothing can be approved, but acceptances are still recorded", async () => {
    const s = await setup(null);
    const a = (await s.accept()).json();
    expect(a.adminNotified).toBe(false);
    expect((await s.decide(a.approvalId, "approve")).statusCode).toBe(503);
  });
});
