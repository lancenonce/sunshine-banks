import { Type, type Static } from "typebox";
import type { SunshineClient } from "../client.js";
import { failure, type ToolResult } from "./result.js";
import { apiFailure, NO_SENDER, requesterFrom, type RequesterContext } from "./remote.js";

/**
 * sunshine_accept_quote (step 2.10): the user accepts one of their own quotes, which sends it to
 * the Sunshine Banks admin group for review. This never approves anything: there is no field for
 * a decision, a rate or a reason. The API writes the case from the stored quote, only accepts a
 * quote this chat was given, and only a tap in the admin group decides.
 */
export const ACCEPT_TOOL_NAMES = ["sunshine_accept_quote"] as const;

export const AcceptParams = Type.Object(
  { quoteId: Type.String({ pattern: "^Q-[0-9A-Za-z-]{1,60}$", description: "The quote the user just accepted (Q-…), from the sunshine_quote result in this chat." }) },
  { additionalProperties: false },
);

export function createAcceptTools(client: SunshineClient, ctx: RequesterContext) {
  const requester = requesterFrom(ctx);
  return [
    {
      name: "sunshine_accept_quote",
      label: "Accept quote",
      description:
        "Send a quote the user has clearly accepted (they tapped or said Accept) to the Sunshine Banks team for review. " +
        "It does not approve the loan. Only call after an explicit yes from the user.",
      parameters: AcceptParams,
      async execute(_id: string, p: Static<typeof AcceptParams>, signal?: AbortSignal): Promise<ToolResult> {
        if (!requester) return failure("sunshine_accept_quote", NO_SENDER);
        try {
          const a = await client.acceptQuote(requester, p.quoteId, signal);
          const text =
            a.status === "approved"
              ? `Quote ${a.quoteId} is already approved. Tell the user the next step (agreement and deposit) comes by message.`
              : `Quote ${a.quoteId} is sent for review (${a.approvalId}). A team member reviews it; the user gets a message here with the outcome. ` +
                "Tell them that plainly. Do not say it is approved, and do not promise timing.";
          return { content: [{ type: "text", text }], details: { ok: true, approvalId: a.approvalId, status: a.status } };
        } catch (e) {
          return apiFailure("sunshine_accept_quote", e);
        }
      },
    },
  ];
}
