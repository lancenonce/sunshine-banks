import { Type, type Static } from "typebox";
import type { SunshineClient } from "../client.js";
import { diffText, memoryText, type MemoryChanges } from "../memory.js";
import { Load } from "./quote.js";
import { failure, type ToolResult } from "./result.js";
import { apiFailure, NO_SENDER, requesterFrom, type RequesterContext } from "./remote.js";

/**
 * sunshine_memory (step 2.9): show the user's memory, or propose a change to it. Scoped to the
 * chat's verified sender. A pricing fact never changes from here: the API holds it as a pending
 * diff and a Confirm / Cancel card is posted; only the user's tap applies it (and re-quotes).
 * Preferences apply at once. There are no rate, price or approval fields: those aren't memory.
 */
export const MEMORY_TOOL_NAMES = ["sunshine_memory"] as const;

const Facts = Type.Object(
  {
    market: Type.Optional(Type.Union([Type.Literal("RW"), Type.Literal("NG")])),
    city: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
    gridSpendLocalPerMonth: Type.Optional(Type.Number({ minimum: 0, description: "Monthly grid electricity spend, local currency." })),
    generatorFuelLocalPerWeek: Type.Optional(Type.Number({ minimum: 0, description: "Weekly generator fuel spend, local currency. 0 if they no longer use one." })),
    outageHoursPerDay: Type.Optional(Type.Number({ minimum: 0, maximum: 24 })),
    loads: Type.Optional(Type.Array(Load, { minItems: 1, maxItems: 40, description: "The full appliance list after the change (it replaces the old list)." })),
    wantsBattery: Type.Optional(Type.Boolean()),
    requestedDepositUsd: Type.Optional(Type.Number({ minimum: 0 })),
  },
  { additionalProperties: false },
);

const Prefs = Type.Object(
  {
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 40, description: "What they'd like to be called." })),
    payday: Type.Optional(Type.Integer({ minimum: 1, maximum: 31, description: "Day of the month they get paid." })),
    reminderTime: Type.Optional(Type.String({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$", description: "Preferred reminder time, 24h HH:MM." })),
    language: Type.Optional(Type.String({ minLength: 2, maxLength: 20 })),
    tone: Type.Optional(Type.Union([Type.Literal("friendly"), Type.Literal("brief"), Type.Literal("formal")])),
  },
  { additionalProperties: false },
);

export const MemoryParams = Type.Object(
  {
    action: Type.Union([Type.Literal("view"), Type.Literal("update")], { description: "view: show their memory. update: propose the changes they just stated." }),
    facts: Type.Optional(Facts),
    prefs: Type.Optional(Prefs),
  },
  { additionalProperties: false },
);

export function createMemoryTools(client: SunshineClient, ctx: RequesterContext) {
  const requester = requesterFrom(ctx);
  return [
    {
      name: "sunshine_memory",
      label: "My memory",
      description:
        "The user's Sunshine Banks memory: the facts behind their quote (spend, generator, outages, appliances, battery, deposit) and preferences (name, payday, reminder time, language, tone). " +
        "view: show it. update: when the user states a changed fact or preference, pass only what changed. Pricing changes are shown as a diff with a Confirm button and re-quote only after they tap it; preferences save at once.",
      parameters: MemoryParams,
      async execute(_id: string, p: Static<typeof MemoryParams>, signal?: AbortSignal): Promise<ToolResult> {
        if (!requester) return failure("sunshine_memory", NO_SENDER);
        try {
          if (p.action === "view") {
            const v = await client.memory(requester, signal);
            return { content: [{ type: "text", text: `${memoryText(v)}\n\nRelay this to the user as written.` }], details: { ok: true, view: v } };
          }
          const changes: MemoryChanges = {};
          if (p.facts && Object.keys(p.facts).length) changes.facts = p.facts;
          if (p.prefs && Object.keys(p.prefs).length) changes.prefs = p.prefs;
          if (!changes.facts && !changes.prefs) return failure("sunshine_memory", "no change was given. Ask the user what they want to change.");
          const r = await client.proposeMemory(requester, changes, signal);
          if (r.status === "unchanged") {
            return { content: [{ type: "text", text: `Nothing to change: memory v${r.fromVersion} already says that. Tell the user.` }], details: { ok: true, status: r.status } };
          }
          if (r.status === "applied") {
            return {
              content: [{ type: "text", text: `Saved to memory v${r.toVersion}:\n${diffText(r.diff)}\nPreferences take effect right away. Confirm this to the user briefly.` }],
              details: { ok: true, status: r.status, toVersion: r.toVersion, diff: r.diff },
            };
          }
          return {
            content: [
              {
                type: "text",
                text:
                  `Proposed change to memory (NOT saved yet):\n${diffText(r.diff)}\n` +
                  "A card with this diff and [Confirm] [Cancel] buttons has been posted in the chat. Tell the user to check it and tap Confirm; " +
                  "the change is saved and a fresh quote is made only then. Do not call sunshine_quote yourself now, and never say the change is saved.",
              },
            ],
            details: { ok: true, status: r.status, pendingId: r.pendingId, fromVersion: r.fromVersion, diff: r.diff },
          };
        } catch (e) {
          return apiFailure("sunshine_memory", e);
        }
      },
    },
  ];
}
