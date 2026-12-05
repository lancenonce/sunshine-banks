import { Type, type Static } from "typebox";
import { SunshineApiError, type SunshineClient } from "../client.js";
import { whyText } from "../workcards.js";
import { failure, type ToolResult } from "./result.js";
import { NO_SENDER, requesterFrom, type RequesterContext } from "./remote.js";

/**
 * Step 2.7: "why?" in conversation. Replays a stored work card (the decision, the engine's
 * reasons, the numbers, the sources, and a re-checked hash). Scoped to the chat's verified
 * sender like the other personal tools: the model can name a decision, never a person.
 */
export const WHY_TOOL_NAMES = ["sunshine_why"] as const;

export const WhyParams = Type.Object(
  {
    ref: Type.Optional(
      Type.String({
        pattern: "^[A-Za-z0-9-]{4,64}$",
        description: "A quote id (Q-…), agreement id (AG-…), work card id (WC-…) or hash prefix. Omit for the latest decision.",
      }),
    ),
  },
  { additionalProperties: false },
);

export function createWhyTools(client: SunshineClient, ctx: RequesterContext) {
  const requester = requesterFrom(ctx);
  return [
    {
      name: "sunshine_why",
      label: "Why?",
      description:
        "Explain an earlier Sunshine Banks decision from its stored record: why a quote came out as it did, why a payment changed, what a switch did. " +
        "Call when the user asks why. Relay the explanation as given; never add reasons of your own.",
      parameters: WhyParams,
      async execute(_id: string, p: Static<typeof WhyParams>, signal?: AbortSignal): Promise<ToolResult> {
        if (!requester) return failure("sunshine_why", NO_SENDER);
        try {
          const card = p.ref ? await client.workCard(p.ref, requester, signal) : (await client.recentWorkCards(requester, signal)).cards[0];
          if (!card) return failure("sunshine_why", "there are no decisions to explain yet for this chat. Suggest asking for a quote first.");
          return { content: [{ type: "text", text: whyText(card) }], details: { ok: true, cardId: card.cardId, verified: card.verified ?? null } };
        } catch (e) {
          if (e instanceof SunshineApiError && e.status === 404) {
            return failure("sunshine_why", `no decision "${p.ref}" was found for this chat. It may belong to someone else, or the id is mistyped.`);
          }
          return failure("sunshine_why", (e as Error).message);
        }
      },
    },
  ];
}
