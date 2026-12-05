/**
 * Admin group buttons (step 2.10). The API posts each acceptance to the admin group with
 * [✅ Approve] [❌ Reject] (callback "appr:ok|no:<approvalId>"). A tap arrives here; the plugin
 * passes the chat it came from and the tapper to the API, which only accepts the configured
 * admin group. The message is then updated with who decided.
 */
import { SunshineApiError, type SunshineClient } from "./client.js";

export const APPROVAL_NAMESPACE = "appr";

/** The parts of OpenClaw's Telegram interactive context used here. */
export interface ApprovalTapCtx {
  senderId?: string;
  senderUsername?: string;
  callback: { payload: string; chatId: string; messageText?: string };
  respond: {
    reply(p: { text: string }): Promise<void>;
    editMessage(p: { text: string; buttons?: Array<Array<{ text: string; callback_data: string }>> }): Promise<void>;
  };
}

export function createApprovalHandlers(deps: { client: SunshineClient }) {
  async function onTelegramTap(t: ApprovalTapCtx): Promise<{ handled: boolean }> {
    const [action, approvalId] = t.callback.payload.split(":", 2);
    if (!approvalId || (action !== "ok" && action !== "no") || !t.senderId) return { handled: false };
    const decision = action === "ok" ? "approve" : "reject";
    try {
      const a = await deps.client.decideApproval(approvalId, decision, { chatId: t.callback.chatId, senderId: t.senderId });
      const who = t.senderUsername ? `@${t.senderUsername}` : `user …${t.senderId.slice(-3)}`;
      const outcome = a.status === "approved" ? `✅ Approved by ${who}. The customer has been told.` : `❌ Rejected by ${who}. The customer has been told.`;
      await t.respond.editMessage({ text: `${(t.callback.messageText ?? approvalId).replace(/^🟡 Approval needed/, "Approval")}\n\n${outcome}`, buttons: [] });
    } catch (e) {
      const msg =
        e instanceof SunshineApiError && [403, 404, 409, 503].includes(e.status) ? e.message : `Couldn't record that decision (${(e as Error).message}). Try again.`;
      await t.respond.reply({ text: msg });
    }
    return { handled: true };
  }
  return { onTelegramTap };
}
