import { describe, expect, it, vi } from "vitest";
import { SunshineApiError, type SunshineClient } from "../src/client.js";
import { createWhyTools, WhyParams } from "../src/tools/why.js";
import type { WorkCard } from "../src/workcards.js";

const card: WorkCard = {
  cardId: "WC-1-abcd",
  createdAt: "2026-12-05T10:00:00.000Z",
  hash: "ab".repeat(32),
  tool: "sunshine_quote",
  title: "Quoted 2 kWp + 5 kWh",
  math: [{ label: "Payment (I)", value: "₦138,800" }],
  inputs: {},
  refs: { quoteId: "Q-abc-1234" },
  reasons: ["Battery removed to fit your budget"],
  sources: [],
  verified: true,
};

function tool(client: Partial<Record<"workCard" | "recentWorkCards", unknown>>, ctx = { requesterSenderId: "42", messageChannel: "telegram" }) {
  return createWhyTools(client as unknown as SunshineClient, ctx)[0]!;
}

describe("sunshine_why", () => {
  it("takes only an optional decision ref: no person, site or account parameter", () => {
    expect(Object.keys(WhyParams.properties)).toEqual(["ref"]);
    expect(WhyParams.required ?? []).toEqual([]);
  });

  it("replays the latest decision, or the named one, for the verified sender only", async () => {
    const workCard = vi.fn(async () => card);
    const recentWorkCards = vi.fn(async () => ({ cards: [card] }));
    const t = tool({ workCard, recentWorkCards });
    const latest = await t.execute("c1", {});
    expect(recentWorkCards).toHaveBeenCalledWith("telegram:42", undefined);
    expect(latest.content[0]!.text).toMatch(/^Why: Quoted[\s\S]*Battery removed to fit your budget[\s\S]*✓ Unchanged/);
    await t.execute("c2", { ref: "Q-abc-1234" });
    expect(workCard).toHaveBeenCalledWith("Q-abc-1234", "telegram:42", undefined);
  });

  it("someone else's decision, nothing yet, and no verified sender all fail plainly", async () => {
    const notMine = tool({ workCard: vi.fn(async () => Promise.reject(new SunshineApiError("x", 404))) });
    expect((await notMine.execute("c", { ref: "Q-other-0001" })).details).toMatchObject({ ok: false });
    const empty = tool({ recentWorkCards: vi.fn(async () => ({ cards: [] })) });
    expect((await empty.execute("c", {})).content[0]!.text).toContain("no decisions to explain yet");
    const anon = tool({}, { requesterSenderId: "", messageChannel: "telegram" });
    expect((await anon.execute("c", {})).content[0]!.text).toContain("no verified sender");
  });
});
