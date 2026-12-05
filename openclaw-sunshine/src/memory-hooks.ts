/**
 * Editable memory in chat (step 2.9).
 *  - After sunshine_memory proposes a pricing change, a card with the diff and
 *    [✓ Confirm] [Cancel] is posted. Only the user's tap applies it.
 *  - Confirm saves a new version, then (for pricing facts) re-quotes from memory: the new quote
 *    records the new memoryRef and gets its own work card.
 *  - /memory shows the file with Edit buttons; Edit sends a message as the user ("I want to
 *    update my generator fuel spend") so the assistant asks for the new value.
 *  - History lists versions; Forget me deletes memory and work cards after a second tap.
 * Every tap is checked against the tapping sender: the API only acts on that user's memory.
 */
import { SunshineApiError, type SunshineClient } from "./client.js";
import { EDITABLE, historyText, memoryText, proposalText, quoteFromFacts, type MemoryProposal } from "./memory.js";
import { quoteText } from "./tools/quote.js";
import { cardText, toWorkCard } from "./workcards.js";
import {
  postChatNotice,
  requesterOf,
  telegramButtons,
  type AfterToolCall,
  type Logger,
  type NoticeRuntime,
  type ToolHookCtx,
} from "./workcard-hooks.js";

export const MEMORY_NAMESPACE = "mem";
export const MEMORY_NOTICE_TYPE = "sunshine-memory-change";

type Btn = { text: string; callback_data: string };

/** The parts of OpenClaw's Telegram interactive context used here. */
export interface MemoryTapCtx {
  senderId?: string;
  callback: { payload: string };
  respond: {
    reply(p: { text: string; buttons?: Btn[][] }): Promise<void>;
    editMessage(p: { text: string; buttons?: Btn[][] }): Promise<void>;
  };
}

const cb = (payload: string) => `${MEMORY_NAMESPACE}:${payload}`;
const btn = (text: string, payload: string): Btn => ({ text, callback_data: cb(payload) });
const pres = (label: string, payload: string) => ({ label, action: { type: "callback" as const, value: cb(payload) } });
type PresButton = ReturnType<typeof pres>;
/** A command reply with text and a row of callback buttons (OpenClaw MessagePresentation). */
const withButtons = (text: string, buttons: PresButton[]) => ({
  text,
  presentation: { blocks: [{ type: "text" as const, text }, { type: "buttons" as const, buttons }] },
});

function failText(e: unknown): string {
  if (e instanceof SunshineApiError && [404, 409, 410].includes(e.status)) return e.message;
  return `Couldn't reach your memory right now (${(e as Error).message}).`;
}

export function createMemoryHandlers(deps: { client: SunshineClient; runtime: NoticeRuntime; log: Logger }) {
  const { client, runtime, log } = deps;

  /** after_tool_call: a pending pricing change gets its Confirm / Cancel card. */
  async function afterToolCall(event: AfterToolCall, ctx: ToolHookCtx): Promise<void> {
    if (event.toolName !== "sunshine_memory" || event.error) return;
    try {
      const d = (event.result as { details?: { ok?: boolean; status?: string; pendingId?: string; fromVersion?: number; diff?: string[] } } | undefined)?.details;
      if (!d?.ok || d.status !== "pending" || !d.pendingId) return;
      const p: Extract<MemoryProposal, { status: "pending" }> = { status: "pending", pendingId: d.pendingId, fromVersion: d.fromVersion ?? 0, diff: d.diff ?? [], pricingChanged: true, changes: [] };
      const status = await postChatNotice(runtime, ctx, {
        type: MEMORY_NOTICE_TYPE,
        text: proposalText(p),
        data: { pendingId: p.pendingId },
        buttons: [pres("✓ Confirm", `ok:${p.pendingId}`), pres("Cancel", `no:${p.pendingId}`)],
        idempotencyKey: `${MEMORY_NAMESPACE}:${ctx.toolCallId ?? event.toolCallId ?? p.pendingId}`,
      });
      if (status !== "posted" && status !== "skipped") log.warn(`sunshine: memory change card not posted (${status})`);
    } catch (e) {
      log.warn(`sunshine: memory change card failed: ${(e as Error).message}`);
    }
  }

  /** After a confirmed pricing change: a fresh quote from memory, with its own work card. */
  async function requote(requester: string, applied: Extract<MemoryProposal, { status: "applied" }>, t: MemoryTapCtx) {
    const req = quoteFromFacts(applied.view.body.facts, applied.view.memoryRef);
    if (!req) {
      await t.respond.reply({ text: "Saved. I'll use it for your next quote (I don't have enough details to re-price yet)." });
      return;
    }
    try {
      const r = await client.quote(req);
      const draft = toWorkCard("sunshine_quote", req as unknown as Record<string, unknown>, { ok: true, quoteId: r.quoteId, result: r });
      const card = draft ? await client.saveWorkCard(draft, requester) : null;
      const summary = quoteText(r).split("\n\n[quote")[0]!;
      await t.respond.reply({
        text: [`New quote from memory ${applied.view.memoryRef}:`, "", summary, ...(card ? ["", cardText(card)] : [])].join("\n"),
        ...(card && { buttons: telegramButtons(card.cardId, false) }),
      });
    } catch (e) {
      await t.respond.reply({ text: `Saved, but the new quote failed (${(e as Error).message}). Ask me for a quote and I'll use the updated memory.` });
    }
  }

  async function onTelegramTap(t: MemoryTapCtx): Promise<{ handled: boolean; submitText?: string }> {
    const [action, arg] = t.callback.payload.split(":", 2) as [string, string | undefined];
    const requester = requesterOf({ channel: "telegram", senderId: t.senderId });
    if (!requester) {
      await t.respond.reply({ text: "I can't tell who's asking here, so I can't touch any memory." });
      return { handled: true };
    }
    try {
      switch (action) {
        case "ok": {
          if (!arg) return { handled: false };
          const applied = await client.confirmMemory(requester, arg);
          await t.respond.editMessage({ text: [`✓ Saved as memory v${applied.toVersion} (${applied.view.memoryRef})`, "", ...applied.diff].join("\n") });
          if (applied.pricingChanged) await requote(requester, applied, t);
          return { handled: true };
        }
        case "no": {
          if (!arg) return { handled: false };
          await client.cancelMemory(requester, arg);
          await t.respond.editMessage({ text: "Cancelled. Your memory is unchanged." });
          return { handled: true };
        }
        case "edit": {
          const field = arg ? EDITABLE[arg] : undefined;
          if (!field) return { handled: false };
          // Acts as the user typing it: the assistant asks for the new value, then proposes.
          return { handled: true, submitText: field.ask };
        }
        case "hist":
          await t.respond.reply({ text: historyText(await client.memoryHistory(requester)) });
          return { handled: true };
        case "forget":
          await t.respond.reply({
            text: "Delete your Sunshine Banks memory (every version) and all your work cards? This can't be undone. Your device link and any loan are not affected.",
            buttons: [[btn("Yes, delete everything", "forget!"), btn("Keep it", "keep")]],
          });
          return { handled: true };
        case "forget!": {
          const r = await client.forgetMe(requester);
          await t.respond.editMessage({ text: `Done. Deleted ${r.versions} memory version${r.versions === 1 ? "" : "s"} and ${r.cards} work card${r.cards === 1 ? "" : "s"}.` });
          return { handled: true };
        }
        case "keep":
          await t.respond.editMessage({ text: "Kept. Nothing was deleted." });
          return { handled: true };
        default:
          return { handled: false };
      }
    } catch (e) {
      await t.respond.reply({ text: failText(e) });
      return { handled: true };
    }
  }

  /** /memory, /memory history, /memory forget */
  async function memoryCommand(ctx: { args?: string; senderId?: string; channel: string }) {
    const requester = requesterOf({ channel: ctx.channel, senderId: ctx.senderId });
    if (!requester) return { text: "I can't tell who's asking here." };
    const sub = ctx.args?.trim().toLowerCase().split(/\s+/)[0] ?? "";
    try {
      if (sub === "history") return { text: historyText(await client.memoryHistory(requester)) };
      if (sub === "forget") {
        const text = "Delete your Sunshine Banks memory (every version) and all your work cards? This can't be undone.";
        return withButtons(text, [pres("Yes, delete everything", "forget!"), pres("Keep it", "keep")]);
      }
      const v = await client.memory(requester);
      const text = memoryText(v);
      const edits = v.body.facts.generatorFuelLocalPerWeek !== undefined ? ["grid", "gen", "apps", "pay"] : ["grid", "apps", "bat", "pay"];
      const buttons = [...edits.map((k) => pres(`✏️ ${EDITABLE[k]!.label}`, `edit:${k}`)), pres("🕘 History", "hist"), pres("🗑 Forget me", "forget")];
      return withButtons(text, buttons);
    } catch (e) {
      return { text: failText(e) };
    }
  }

  return { afterToolCall, onTelegramTap, memoryCommand };
}
