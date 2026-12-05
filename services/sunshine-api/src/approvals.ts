import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { tx, type Db } from "./db.js";
import type { QuoteStore, StoredQuote } from "./quotes.js";
import { parseRequester, requesterKey } from "./remote.js";
import type { InlineButton, Notifier } from "./telegram.js";
import type { WorkCardStore } from "./workcards.js";

/**
 * Admin approvals (step 2.10, spec §7.3). A borrower accepting a quote creates a proposal; the
 * admin group gets it with Approve / Reject buttons; only a tap from that group decides it.
 *
 * The agent can't approve and can't write the case for approval: the reasons are built here
 * from the stored quote (the engine's own affordability check and adjustments). Approval is a
 * stub until step 3.7 makes it an on-chain co-signature.
 */
export type ApprovalStatus = "pending" | "approved" | "rejected";

export interface Approval {
  approvalId: string;
  createdAt: string;
  quoteId: string;
  requester: string;
  status: ApprovalStatus;
  summary: string;
  reasons: string[];
  decidedBy?: string;
  decidedAt?: string;
  adminNotified: boolean;
}

export class ApprovalError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const APPROVAL_NAMESPACE = "appr";
const money = (sym: string, n: number) => `${sym}${Math.round(n).toLocaleString("en-US")}`;

/** What the admin sees: built only from the stored quote. */
export function caseFor(q: StoredQuote): { summary: string; reasons: string[] } {
  const o = q.quote.offer;
  const sym = q.quote.currency === "NGN" ? "₦" : `${q.quote.currency} `;
  const system = `${o.kwp} kWp${o.batteryKwh ? ` + ${o.batteryKwh} kWh` : ""}`;
  return {
    summary: `${system} in ${q.location.city ?? "their area"} · ${money(sym, o.price.installmentLocal)}/month × ${o.tenorMonths} · deposit $${Math.round(o.price.depositUsd)}`,
    reasons: [
      `Affordability: ${money(sym, o.price.installmentLocal)}/month is within the ${money(sym, o.affordability.capLocal)} cap from their own spend`,
      ...q.quote.adjustments,
      `APR ${(q.quote.apr.apr * 100).toFixed(2)}% from pricing engine ${q.quote.formulaVersion}`,
      `Sun data: ${q.climatology.source}${q.quote.memoryRef ? ` · facts from memory ${q.quote.memoryRef}` : ""}`,
    ],
  };
}

/** Admin group view of a requester: enough to tell people apart, not their chat id. */
const masked = (requester: string) => `${requester.split(":")[0]} user …${requester.slice(-3)}`;

export class ApprovalBook {
  constructor(
    private readonly d: { db: Db; quotes: QuoteStore; cards: WorkCardStore; notifier: Notifier; adminChatId?: string; now?: () => number },
  ) {}

  private nowIso() {
    return new Date(this.d.now?.() ?? Date.now()).toISOString();
  }

  private row(where: string, ...args: string[]): Approval | undefined {
    const r = this.d.db.prepare(`SELECT body FROM approvals WHERE ${where} ORDER BY created_at DESC LIMIT 1`).get(...args) as { body: string } | undefined;
    return r ? (JSON.parse(r.body) as Approval) : undefined;
  }

  private save(a: Approval) {
    this.d.db
      .prepare("INSERT OR REPLACE INTO approvals (approval_id, created_at, quote_id, requester, status, body) VALUES (?, ?, ?, ?, ?, ?)")
      .run(a.approvalId, a.createdAt, a.quoteId, a.requester, a.status, JSON.stringify(a));
  }

  get(approvalId: string): Approval | undefined {
    return this.row("approval_id = ?", approvalId);
  }

  list(requester?: string): Approval[] {
    const rows = (
      requester
        ? this.d.db.prepare("SELECT body FROM approvals WHERE requester = ? ORDER BY created_at DESC LIMIT 50").all(requester)
        : this.d.db.prepare("SELECT body FROM approvals ORDER BY created_at DESC LIMIT 50").all()
    ) as Array<{ body: string }>;
    return rows.map((r) => JSON.parse(r.body) as Approval);
  }

  /** The borrower accepts one of their own quotes: a proposal for the admin group. */
  async accept(requester: string, quoteId: string): Promise<Approval> {
    const q = this.d.quotes.get(quoteId);
    // Only a quote this chat was actually given (it has a work card for this requester).
    if (!q || !this.d.cards.find(quoteId, requester)) throw new ApprovalError(404, "unknown_quote", `No quote ${quoteId} was made in this chat.`);
    if (q.quote.status !== "ok") throw new ApprovalError(409, "unaffordable", "That quote didn't fit the budget, so it can't be accepted. Ask for a new quote.");
    const open = this.row("quote_id = ? AND requester = ? AND status != 'rejected'", quoteId, requester);
    if (open) return open; // accepting twice doesn't create two proposals
    const { summary, reasons } = caseFor(q);
    const a: Approval = {
      approvalId: `AP-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`,
      createdAt: this.nowIso(),
      quoteId,
      requester,
      status: "pending",
      summary,
      reasons,
      adminNotified: false,
    };
    this.save(a);
    if (this.d.adminChatId) {
      a.adminNotified = await this.d.notifier.send(this.d.adminChatId, this.adminText(a), this.buttons(a));
      this.save(a);
    }
    return a;
  }

  adminText(a: Approval): string {
    return [
      `🟡 Approval needed · ${a.approvalId}`,
      `Quote ${a.quoteId} for ${masked(a.requester)}`,
      a.summary,
      "",
      "Why the engine supports it:",
      ...a.reasons.map((r) => `• ${r}`),
      "",
      "The assistant can't approve. Only a tap in this group decides.",
    ].join("\n");
  }

  buttons(a: Approval): InlineButton[][] {
    return [[{ text: "✅ Approve", callback_data: `${APPROVAL_NAMESPACE}:ok:${a.approvalId}` }, { text: "❌ Reject", callback_data: `${APPROVAL_NAMESPACE}:no:${a.approvalId}` }]];
  }

  /** A decision from the admin group. The chat the tap came from must be the admin group. */
  async decide(approvalId: string, decision: "approve" | "reject", by: { chatId: string; senderId: string }): Promise<Approval> {
    if (!this.d.adminChatId) throw new ApprovalError(503, "no_admin_group", "No admin group is configured (TG_ADMIN_CHAT_ID).");
    if (by.chatId !== this.d.adminChatId) throw new ApprovalError(403, "not_admin_group", "Only the Sunshine Banks admin group can approve or reject.");
    const a = tx(this.d.db, () => {
      const cur = this.get(approvalId);
      if (!cur) throw new ApprovalError(404, "unknown_approval", `No approval ${approvalId}.`);
      if (cur.status !== "pending") throw new ApprovalError(409, "already_decided", `${approvalId} was already ${cur.status} by ${cur.decidedBy ?? "someone"}.`);
      const next: Approval = { ...cur, status: decision === "approve" ? "approved" : "rejected", decidedBy: `telegram:${by.senderId}`, decidedAt: this.nowIso() };
      this.save(next);
      return next;
    });
    await this.tellBorrower(a);
    return a;
  }

  /** The borrower hears the outcome in their own chat (Telegram DMs: chat id = user id). */
  private async tellBorrower(a: Approval) {
    const [channel, id] = a.requester.split(":");
    if (channel !== "telegram" || !id) return;
    const text =
      a.status === "approved"
        ? `✅ Good news: your Sunshine Banks quote ${a.quoteId} was approved.\n${a.summary}\nNext: reply here with your public wallet address (0x…) and the assistant will set up your agreement and deposit address. Never share a private key or seed phrase.`
        : `Your Sunshine Banks quote ${a.quoteId} wasn't approved this time. A team member will contact you about options.`;
    await this.d.notifier.send(id, text);
  }
}

export function registerApprovalRoutes(app: FastifyInstance, book: ApprovalBook) {
  const fail = (e: unknown, reply: { code(n: number): { send(b: unknown): unknown } }) => {
    if (e instanceof ApprovalError) return reply.code(e.status).send({ error: e.code, message: e.message });
    throw e;
  };

  app.post<{ Params: { id: string } }>(
    "/me/quotes/:id/accept",
    { schema: { params: { type: "object", properties: { id: { type: "string", pattern: "^Q-[0-9A-Za-z-]{1,60}$" } } } } },
    async (req, reply) => {
      const r = parseRequester(req.headers["x-sunshine-requester"]);
      if (!r) return reply.code(400).send({ error: "no_requester", message: "Accepting a quote needs a verified chat sender." });
      try {
        return await book.accept(requesterKey(r), req.params.id);
      } catch (e) {
        return fail(e, reply);
      }
    },
  );

  app.get("/me/approvals", async (req, reply) => {
    const r = parseRequester(req.headers["x-sunshine-requester"]);
    if (!r) return reply.code(400).send({ error: "no_requester" });
    return { approvals: book.list(requesterKey(r)) };
  });

  // Admin (token, no requester): the operator CLI's view and fallback.
  app.get("/approvals", async () => ({ approvals: book.list() }));

  app.post<{ Params: { id: string }; Body: { decision: "approve" | "reject"; chatId: string; senderId: string } }>(
    "/approvals/:id/decide",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["decision", "chatId", "senderId"],
          properties: {
            decision: { type: "string", enum: ["approve", "reject"] },
            chatId: { type: "string", pattern: "^-?[0-9]{1,20}$" },
            senderId: { type: "string", pattern: "^[0-9A-Za-z_]{1,64}$" },
          },
        },
      },
    },
    async (req, reply) => {
      try {
        return await book.decide(req.params.id, req.body.decision, { chatId: req.body.chatId, senderId: req.body.senderId });
      } catch (e) {
        return fail(e, reply);
      }
    },
  );
}
