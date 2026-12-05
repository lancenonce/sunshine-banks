import { Type, type Static } from "typebox";
import type { SunshineClient } from "../client.js";
import { failure, type ToolResult } from "./result.js";
import { apiFailure, NO_SENDER, requesterFrom, type RequesterContext } from "./remote.js";

/**
 * Write tools (spec §7B.3–7B.4). Registered as OPTIONAL: an agent only gets one if the operator
 * lists it in that agent's tools.allow, so a read-only agent can't move anything however it's
 * prompted. The requester comes from the host context, as for the remote tools.
 *
 * Since step 3.6 create_agreement and admit_investor go on chain (PolicyGuard caps and co-sign
 * apply); propose_approval and request_withdrawal still answer 501 "not available yet", which the
 * tools relay plainly.
 */
export const WRITE_TOOL_NAMES = [
  "sunshine_create_agreement",
  "sunshine_propose_approval",
  "sunshine_admit_investor",
  "sunshine_request_withdrawal",
] as const;

const Address = Type.String({ pattern: "^0x[0-9a-fA-F]{40}$", description: "Public wallet address (0x…). Never ask for a private key or seed phrase." });

export const CreateAgreementParams = Type.Object(
  {
    quoteId: Type.Optional(
      Type.String({ pattern: "^Q-[0-9A-Za-z-]{1,60}$", description: "Optional. Leave out to use the quote this chat had approved (the usual case)." }),
    ),
    borrowerAddress: Address,
  },
  { additionalProperties: false },
);
export const ProposeApprovalParams = Type.Object(
  {
    agreementId: Type.String({ pattern: "^AG-[0-9a-z-]{1,60}$" }),
    reasoning: Type.String({ minLength: 10, maxLength: 2000, description: "Why approving is justified, in plain words; logged on chain." }),
  },
  { additionalProperties: false },
);
export const InvestorAmountParams = Type.Object(
  {
    address: Address,
    amountUsd: Type.Number({ minimum: 0.01, maximum: 1_000_000, description: "USDC amount." }),
  },
  { additionalProperties: false },
);

function done(text: string, details: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], details: { ok: true, ...details } };
}

export function createWriteTools(client: SunshineClient, ctx: RequesterContext) {
  const requester = requesterFrom(ctx);

  return [
    {
      name: "sunshine_create_agreement",
      label: "Sign loan agreement",
      description:
        "Put the loan agreement on chain with the borrower's public wallet address, for the quote the team approved. Returns the deposit amount, the loan's payment address and a wallet link. " +
        "Call it EVERY time the user sends a wallet address after accepting a quote: you can't see the team's decision in this chat, and this tool checks it. " +
        "If the quote isn't approved yet it changes nothing and says so.",
      parameters: CreateAgreementParams,
      async execute(_id: string, p: Static<typeof CreateAgreementParams>, signal?: AbortSignal): Promise<ToolResult> {
        if (!requester) return failure("sunshine_create_agreement", NO_SENDER);
        try {
          const r = await client.createAgreement(requester, p, signal);
          return done(r.message, { result: r });
        } catch (e) {
          return apiFailure("sunshine_create_agreement", e);
        }
      },
    },
    {
      name: "sunshine_propose_approval",
      label: "Propose approval",
      description:
        "Propose approving a funded agreement. Cannot approve: it only proposes. Contract caps and a human co-sign apply.",
      parameters: ProposeApprovalParams,
      async execute(_id: string, p: Static<typeof ProposeApprovalParams>, signal?: AbortSignal): Promise<ToolResult> {
        try {
          const r = await client.proposeApproval(requester, p.agreementId, p.reasoning, signal);
          return done(r.message, { result: r });
        } catch (e) {
          return apiFailure("sunshine_propose_approval", e);
        }
      },
    },
    {
      name: "sunshine_admit_investor",
      label: "Admit investor",
      description:
        "Whitelist the investor's public wallet address for a pool deposit and return the deposit link. Only when they ask to invest a specific amount.",
      parameters: InvestorAmountParams,
      async execute(_id: string, p: Static<typeof InvestorAmountParams>, signal?: AbortSignal): Promise<ToolResult> {
        if (!requester) return failure("sunshine_admit_investor", NO_SENDER);
        try {
          const r = await client.admitInvestor(requester, p, signal);
          return done(r.message, { result: r });
        } catch (e) {
          return apiFailure("sunshine_admit_investor", e);
        }
      },
    },
    {
      name: "sunshine_request_withdrawal",
      label: "Request withdrawal",
      description: "Queue a withdrawal from the pool for the investor's address; paid at the next epoch if liquidity allows.",
      parameters: InvestorAmountParams,
      async execute(_id: string, p: Static<typeof InvestorAmountParams>, signal?: AbortSignal): Promise<ToolResult> {
        if (!requester) return failure("sunshine_request_withdrawal", NO_SENDER);
        try {
          const r = await client.requestWithdrawal(requester, p, signal);
          return done(r.message, { result: r });
        } catch (e) {
          return apiFailure("sunshine_request_withdrawal", e);
        }
      },
    },
  ];
}
