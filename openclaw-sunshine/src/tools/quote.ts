import { Type, type Static } from "typebox";
import { SunshineApiError, type QuoteResponse, type SunshineClient } from "../client.js";
import { failure, type ToolResult } from "./result.js";
import { requesterFrom, type RequesterContext } from "./remote.js";
import { factsFromQuote } from "../memory.js";

export const Load = Type.Object(
  {
    name: Type.String({
      description: "Appliance key: lights (one LED bulb; use count for bulbs), fan, fridge, tv, pump, ac, shop. Other names need watts and hoursPerDay.",
    }),
    count: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "How many of this appliance. Default 1." })),
    watts: Type.Optional(Type.Number({ minimum: 0, description: "Only if the user gave it or the appliance is not a known key." })),
    hoursPerDay: Type.Optional(Type.Number({ minimum: 0, maximum: 24, description: "Only if the user gave it." })),
    daytimeShare: Type.Optional(
      Type.Number({ minimum: 0, maximum: 1, description: "Share used in daylight, 0..1. Only if the user said mostly day or evening." }),
    ),
  },
  { additionalProperties: false },
);

export const QuoteParams = Type.Object(
  {
    market: Type.Union([Type.Literal("RW"), Type.Literal("NG")], { description: "RW = Rwanda (RWF), NG = Nigeria (NGN)." }),
    city: Type.Optional(Type.String({ description: "City or area the user named, e.g. Lagos, Surulere, Kigali. Omit if lat/lon given." })),
    lat: Type.Optional(Type.Number({ minimum: -90, maximum: 90, description: "From a shared Telegram location." })),
    lon: Type.Optional(Type.Number({ minimum: -180, maximum: 180 })),
    gridSpendLocalPerMonth: Type.Number({ minimum: 0, description: "Monthly grid/electricity bill in local currency. 0 if none." }),
    generatorFuelLocalPerWeek: Type.Optional(Type.Number({ minimum: 0, description: "Nigeria: weekly generator fuel spend in naira." })),
    outageHoursPerDay: Type.Optional(Type.Number({ minimum: 0, maximum: 24, description: "Nigeria: hours without grid power per day." })),
    loads: Type.Array(Load, { minItems: 1, maxItems: 40 }),
    wantsBattery: Type.Boolean({ description: "Whether the user wants a battery for evening/outage use." }),
    requestedDepositUsd: Type.Optional(Type.Number({ minimum: 0, description: "Deposit the user offered, in USD. Omit if not stated." })),
  },
  { additionalProperties: false },
);
export type QuoteParamsT = Static<typeof QuoteParams>;

export interface QuoteDetails {
  ok: true;
  quoteId: string;
  /** Wrapped so the nested quote.status ("ok"/"unaffordable") is not read as the call outcome. */
  result: QuoteResponse;
}

export const QUOTE_DESCRIPTION =
  "Price a solar system for a borrower. This is the ONLY source of prices, payments, rates, deposits and system sizes. " +
  "Call it once you know the market, location, monthly grid spend (plus weekly generator fuel in Nigeria), the appliances, and battery preference. " +
  "Relay the returned summary exactly; never round, change or add numbers.";

/** Text the model sees: the verbatim summary plus guardrails and the quote id for follow-ups. */
export function quoteText(r: QuoteResponse): string {
  const lines = [
    r.quote.summaryText,
    "",
    `[quote ${r.quoteId} · formula ${r.quote.formulaVersion} · sun data: ${r.climatology.source}]`,
    "Relay the summary above to the user exactly as written (local currency first). Do not change any number.",
  ];
  if (r.quote.status === "ok") lines.push("Offer: [Accept] [Smaller system] [Questions].");
  return lines.join("\n");
}

/**
 * The quote tool. With a verified chat sender, the user's facts are written to their memory
 * first and the quote records that memory version (spec §7.4: memoryRef). The model never
 * chooses the memoryRef. Without a sender (or if memory is down) the quote still works.
 */
export function createQuoteTool(client: SunshineClient, ctx: RequesterContext = {}) {
  const requester = requesterFrom(ctx);
  return {
    name: "sunshine_quote",
    label: "Sunshine Banks quote",
    description: QUOTE_DESCRIPTION,
    parameters: QuoteParams,
    async execute(_toolCallId: string, params: QuoteParamsT, signal?: AbortSignal): Promise<ToolResult<QuoteDetails | { ok: false; error: string }>> {
      try {
        let memoryRef: string | undefined;
        if (requester) {
          try {
            memoryRef = (await client.recordMemory(requester, factsFromQuote(params), signal)).memoryRef ?? undefined;
          } catch {
            memoryRef = undefined; // memory is best effort; never block a quote on it
          }
        }
        const r = await client.quote({ ...params, ...(memoryRef && { memoryRef }) }, signal);
        return { content: [{ type: "text", text: quoteText(r) }], details: { ok: true, quoteId: r.quoteId, result: r } };
      } catch (e) {
        const msg = e instanceof SunshineApiError ? e.message : `unexpected error: ${(e as Error).message}`;
        return failure("sunshine_quote", msg);
      }
    },
  };
}
