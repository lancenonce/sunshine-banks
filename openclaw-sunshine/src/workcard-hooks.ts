/**
 * Work-card plumbing (spec §7B hooks): after each Sunshine Banks tool call, store the card
 * (API, hashed) and post it into the same chat as a session notice with buttons:
 *   [Show math]  callback "wcard:math:<id>"  → this plugin edits the card open in place
 *   [Why?]       callback "wcard:why:<id>"   → replies with the replay (/why, step 2.7)
 * Cards belong to the chat account that caused them; button taps and /why are checked against
 * the tapping sender, so nobody can open someone else's card.
 */
import type { SunshineClient } from "./client.js";
import { SunshineApiError } from "./client.js";
import { cardMathText, cardText, toWorkCard, type WorkCard } from "./workcards.js";

export const CARD_NAMESPACE = "wcard";
export const CARD_NOTICE_TYPE = "sunshine-work-card";

/** The fields of the after_tool_call event and context this module uses. */
export interface AfterToolCall {
  toolName: string;
  params: Record<string, unknown>;
  result?: unknown;
  error?: string;
  toolCallId?: string;
}
export interface ToolHookCtx {
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  toolCallId?: string;
  requester?: { channel?: string; senderId?: string };
}

/** Subset of api.runtime.system used to post into the chat. */
export interface NoticeRuntime {
  captureSessionGeneration(p: { agentId: string; sessionKey: string }): Promise<{ sessionId: string } | undefined>;
  postSessionNotice(p: {
    generation: { sessionId: string };
    notice: { type: string; text: string; data: Record<string, unknown>; presentation?: unknown };
    idempotencyKey: string;
    deliver?: { skipChannels?: readonly string[] };
  }): Promise<{ status: string }>;
}

export interface Logger {
  warn(msg: string): void;
}

const channelOf = (c: string | undefined) => (c ?? "chat").toLowerCase().replace(/[^a-z0-9-]/g, "") || "chat";

/** "<channel>:<senderId>" from the host's trusted requester, as the remote tools send it. */
export function requesterOf(r: { channel?: string; senderId?: string } | undefined): string | undefined {
  const s = r?.senderId?.trim();
  return s ? `${channelOf(r?.channel)}:${s}` : undefined;
}

/**
 * Who made each tool call. The after_tool_call hook's ctx.requester is absent on hosts that
 * can't prove identity there, but tool factories do get the verified sender
 * (requesterSenderId). Each tool notes its call id → sender when it runs; the hook takes it.
 * In memory only, small and short-lived; nothing reaches the model.
 */
export class CallOwners {
  private readonly m = new Map<string, { requester: string; at: number }>();
  constructor(
    private readonly ttlMs = 10 * 60_000,
    private readonly max = 500,
  ) {}

  note(toolCallId: string | undefined, requester: string | undefined) {
    if (!toolCallId || !requester) return;
    const now = Date.now();
    for (const [k, v] of this.m) if (this.m.size >= this.max || now - v.at > this.ttlMs) this.m.delete(k);
    this.m.set(toolCallId, { requester, at: now });
  }

  take(toolCallId: string | undefined): string | undefined {
    if (!toolCallId) return undefined;
    const v = this.m.get(toolCallId);
    this.m.delete(toolCallId);
    return v && Date.now() - v.at <= this.ttlMs ? v.requester : undefined;
  }
}

/** Wraps each tool's execute so its call id is recorded against the host's verified sender. */
export function stampOwners<T extends { execute: (toolCallId: string, ...rest: never[]) => unknown }>(
  tools: T[],
  ctx: { requesterSenderId?: string; messageChannel?: string },
  owners: CallOwners,
): T[] {
  const requester = requesterOf({ channel: ctx.messageChannel, senderId: ctx.requesterSenderId });
  return tools.map((t) => ({
    ...t,
    execute: ((toolCallId: string, ...rest: never[]) => {
      owners.note(toolCallId, requester);
      return t.execute(toolCallId, ...rest);
    }) as T["execute"],
  }));
}

function buttons(cardId: string, open: boolean) {
  return [
    { label: open ? "Hide math" : "Show math", action: { type: "callback", value: `${CARD_NAMESPACE}:${open ? "hide" : "math"}:${cardId}` } },
    { label: "Why?", action: { type: "callback", value: `${CARD_NAMESPACE}:why:${cardId}` } },
  ];
}

/** Telegram inline keyboard for respond.editMessage (raw callback_data). */
function telegramButtons(cardId: string, open: boolean) {
  return [buttons(cardId, open).map((b) => ({ text: b.label, callback_data: b.action.value }))];
}

/** Plain-language replay of a card: what was asked, what it was based on, what came out. */
export function whyText(c: WorkCard): string {
  const asked = Object.entries(c.inputs)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`);
  return [
    `Why: ${c.title}`,
    "",
    `Tool: ${c.tool} at ${c.createdAt.slice(0, 19).replace("T", " ")} UTC`,
    ...(asked.length ? ["Asked with:", ...asked.map((a) => `• ${a}`)] : []),
    "Based on:",
    ...c.math.map((l) => `• ${l.label}: ${l.value}`),
    "",
    `Every number came from the Sunshine Banks engine, not the assistant. Card ${c.cardId}, hash ${c.hash.slice(0, 16)}…`,
  ].join("\n");
}

export function createWorkCardHandlers(deps: { client: SunshineClient; runtime: NoticeRuntime; log: Logger; owners?: CallOwners }) {
  const { client, runtime, log } = deps;
  const owners = deps.owners ?? new CallOwners();

  /** after_tool_call: store the card and post it to the chat. Never throws (cards are best effort). */
  async function afterToolCall(event: AfterToolCall, ctx: ToolHookCtx): Promise<void> {
    const callId = event.toolCallId ?? ctx.toolCallId;
    const owner = owners.take(callId); // always take, so the map never holds stale entries
    if (!event.toolName.startsWith("sunshine_") || event.error) return;
    const details = (event.result as { details?: unknown } | undefined)?.details;
    const draft = toWorkCard(event.toolName, event.params ?? {}, details);
    if (!draft) return;
    try {
      const requester = requesterOf(ctx.requester) ?? owner;
      // A card nobody can open is useless: say so instead of storing an orphan.
      if (!requester) log.warn(`sunshine: no verified sender for ${event.toolName}; its work card won't open from buttons or /why`);
      const card = await client.saveWorkCard(draft, requester);
      if (!ctx.agentId || !ctx.sessionKey) return;
      const generation = await runtime.captureSessionGeneration({ agentId: ctx.agentId, sessionKey: ctx.sessionKey });
      if (!generation || (ctx.sessionId && generation.sessionId !== ctx.sessionId)) return;
      const text = cardText(card);
      const r = await runtime.postSessionNotice({
        generation,
        notice: {
          type: CARD_NOTICE_TYPE,
          text,
          data: { cardId: card.cardId, hash: card.hash, tool: card.tool },
          presentation: { blocks: [{ type: "text", text }, { type: "buttons", buttons: buttons(card.cardId, false) }] },
        },
        idempotencyKey: `${CARD_NAMESPACE}:${ctx.toolCallId ?? event.toolCallId ?? card.cardId}`,
        deliver: {},
      });
      if (r.status !== "posted") log.warn(`sunshine: work card ${card.cardId} not posted (${r.status})`);
    } catch (e) {
      log.warn(`sunshine: work card for ${event.toolName} failed: ${(e as Error).message}`);
    }
  }

  async function load(idOrRef: string, requester: string | undefined): Promise<WorkCard | string> {
    if (!requester) return "I can't tell who's asking here, so I can't open that card.";
    try {
      return await client.workCard(idOrRef, requester);
    } catch (e) {
      if (e instanceof SunshineApiError && e.status === 404) return `I couldn't find "${idOrRef}" among your work cards.`;
      return `Couldn't open that card right now (${(e as Error).message}).`;
    }
  }

  /** Telegram button taps in the "wcard" namespace. */
  async function onTelegramTap(ctx: TelegramTapCtx): Promise<{ handled: boolean }> {
    const [action, cardId] = ctx.callback.payload.split(":", 2);
    if (!cardId || !["math", "hide", "why"].includes(action ?? "")) return { handled: false };
    const card = await load(cardId, requesterOf({ channel: "telegram", senderId: ctx.senderId }));
    if (typeof card === "string") {
      await ctx.respond.reply({ text: card });
      return { handled: true };
    }
    if (action === "why") await ctx.respond.reply({ text: whyText(card) });
    else if (action === "math") await ctx.respond.editMessage({ text: cardMathText(card), buttons: telegramButtons(card.cardId, true) });
    else await ctx.respond.editMessage({ text: cardText(card), buttons: telegramButtons(card.cardId, false) });
    return { handled: true };
  }

  /** /why <card id | quote id | agreement id>; with no argument, the latest card. */
  async function whyCommand(ctx: { args?: string; senderId?: string; channel: string }): Promise<{ text: string }> {
    const requester = requesterOf({ channel: ctx.channel, senderId: ctx.senderId });
    const arg = ctx.args?.trim();
    if (!arg) {
      if (!requester) return { text: "I can't tell who's asking here." };
      try {
        const { cards } = await client.recentWorkCards(requester);
        if (!cards[0]) return { text: "No decisions to explain yet. Ask for a quote first." };
        return { text: whyText(cards[0]) };
      } catch (e) {
        return { text: `Couldn't load your decisions right now (${(e as Error).message}).` };
      }
    }
    const card = await load(arg.split(/\s+/)[0]!, requester);
    return { text: typeof card === "string" ? card : whyText(card) };
  }

  return { afterToolCall, onTelegramTap, whyCommand };
}

/** The parts of OpenClaw's Telegram interactive context this plugin uses (not exported by the SDK). */
export interface TelegramTapCtx {
  senderId?: string;
  callback: { payload: string };
  respond: {
    reply(p: { text: string }): Promise<void>;
    editMessage(p: { text: string; buttons?: Array<Array<{ text: string; callback_data: string }>> }): Promise<void>;
  };
}
