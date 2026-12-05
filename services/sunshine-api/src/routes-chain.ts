import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Address, Hex } from "viem";
import type { ApprovalBook } from "./approvals.js";
import { Chain, CHAIN_DOWN, ChainError, explain, fromUsd6, type OpenedLoan } from "./chain.js";
import type { Db } from "./db.js";
import type { QuoteStore } from "./quotes.js";
import { parseRequester, requesterKey } from "./remote.js";
import type { SiteStore } from "./sites.js";
import type { Notifier } from "./telegram.js";
import type { WorkCardStore } from "./workcards.js";

/**
 * Agreements and pool admission on chain (step 3.6). The agent's tools reach these; the requester
 * comes from the host (header), never from the model. A loan is only opened for a quote this chat
 * was given AND the admin group approved; the borrower's public address is the only new input.
 */
export interface ChainRouteDeps {
  db: Db;
  chain?: Chain;
  quotes: QuoteStore;
  cards: WorkCardStore;
  approvals: ApprovalBook;
  sites: SiteStore;
  notifier: Notifier;
  adminChatId?: string;
}

export interface ChainLoanRecord extends OpenedLoan {
  quoteId: string;
  requester: string;
  borrower: Address;
  siteId: string;
  depositUsd: number;
  eip681: string;
  chainId: number;
  createdAt: string;
}

const address = { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" } as const;
const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function registerChainRoutes(app: FastifyInstance, d: ChainRouteDeps) {
  const fail = (reply: FastifyReply, e: unknown) => {
    if (e instanceof ChainError) return reply.code(e.status).send({ error: e.code, message: e.message });
    throw e;
  };
  const who = (raw: unknown) => {
    const r = parseRequester(raw as string | undefined);
    return r ? { r, key: requesterKey(r) } : undefined;
  };

  const loanRecord = (quoteId: string): ChainLoanRecord | undefined => {
    const row = d.db.prepare("SELECT body FROM chain_loans WHERE quote_id = ?").get(quoteId) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as ChainLoanRecord) : undefined;
  };

  /** Still on the chain? Anvil restarts wipe it (and redeploys reuse the same addresses). */
  const stillThere = async (rec: ChainLoanRecord) => {
    const l = await d.chain!.loan(rec.loanId);
    return l.status !== 0 && l.borrower.toLowerCase() === rec.borrower.toLowerCase();
  };

  const agreementText = (rec: ChainLoanRecord, again: boolean) =>
    [
      `${again ? "Your agreement is already" : "Agreement"} #${rec.loanId} is on the test chain (no real money).`,
      `To start: send the deposit of ${money(rec.depositUsd)} in test USDC (mUSDC) to your loan's own payment address:`,
      rec.payBox,
      "It's booked automatically when it arrives, and your first monthly payment is due the month after.",
      `Wallet link: ${rec.eip681}`,
    ].join("\n");

  app.post<{ Body: { quoteId?: string; borrowerAddress: Address } }>(
    "/agreements",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["borrowerAddress"],
          properties: { quoteId: { type: "string", pattern: "^Q-[0-9A-Za-z-]{1,60}$" }, borrowerAddress: address },
        },
      },
    },
    async (req, reply) => {
      const me = who(req.headers["x-sunshine-requester"]);
      if (!me) return reply.code(400).send({ error: "no_requester", message: "Signing an agreement needs a verified chat sender." });
      const { borrowerAddress } = req.body;
      // No quote named: the chat's latest approved acceptance, else its latest one (so the answer
      // says "still in review" or "not approved" for the quote they actually accepted).
      const mine = d.approvals.list(me.key);
      const quoteId = req.body.quoteId ?? (mine.find((a) => a.status === "approved") ?? mine[0])?.quoteId;
      if (!quoteId) return reply.code(409).send({ error: "not_accepted", message: "There's no accepted quote in this chat yet. Accept a quote first; the team reviews it before an agreement is made." });
      const q = d.quotes.get(quoteId);
      const card = d.cards.find(quoteId, me.key);
      if (!q || !card) return reply.code(404).send({ error: "unknown_quote", message: `No quote ${quoteId} was made in this chat.` });
      const approval = d.approvals.list(me.key).find((a) => a.quoteId === quoteId);
      if (!approval) return reply.code(409).send({ error: "not_accepted", message: `Quote ${quoteId} hasn't been accepted yet. Accept it first; the team reviews it before an agreement is made.` });
      if (approval.status === "pending") return reply.code(409).send({ error: "awaiting_review", message: `Quote ${quoteId} is still with the team for review. Nothing was taken or changed.` });
      if (approval.status === "rejected") return reply.code(409).send({ error: "rejected", message: `Quote ${quoteId} wasn't approved, so there's no agreement to sign.` });
      if (!d.chain) return reply.code(503).send({ error: "chain_off", message: CHAIN_DOWN });

      try {
        const existing = loanRecord(quoteId);
        if (existing && existing.requester === me.key) {
          if (await stillThere(existing)) return { ...existing, message: agreementText(existing, true) };
          d.db.prepare("DELETE FROM chain_loans WHERE quote_id = ?").run(quoteId); // chain was reset: open it again
        }
        const p = q.quote.offer.price;
        const siteId = d.sites.findByOwner(me.r.channel, me.r.senderId)?.siteId ?? quoteId;
        const opened = await d.chain.openLoan({
          borrower: borrowerAddress,
          terms: {
            siteId,
            market: q.quote.market,
            capexUsd: p.capexUsd,
            depositUsd: p.depositUsd,
            principalUsd: p.principalUsd,
            installmentUsd: p.installmentUsd,
            apr: p.apr,
            tenorMonths: p.tenorMonths,
          },
          cardHash: `0x${card.hash}` as Hex,
          ref: quoteId,
        });
        const rec: ChainLoanRecord = {
          ...opened,
          quoteId,
          requester: me.key,
          borrower: borrowerAddress,
          siteId,
          depositUsd: fromUsd6(BigInt(opened.depositUsd6)),
          eip681: d.chain.eip681(opened.payBox, BigInt(opened.depositUsd6)),
          chainId: d.chain.d.chainId,
          createdAt: new Date().toISOString(),
        };
        d.db.prepare("INSERT OR REPLACE INTO chain_loans (quote_id, requester, loan_id, created_at, body) VALUES (?, ?, ?, ?, ?)").run(quoteId, me.key, rec.loanId, rec.createdAt, JSON.stringify(rec));
        return { ...rec, message: agreementText(rec, false) };
      } catch (e) {
        return fail(reply, e);
      }
    },
  );

  /** The requester's on-chain loans (the bot can repeat the payment address). */
  app.get("/me/chain-loans", async (req, reply) => {
    const me = who(req.headers["x-sunshine-requester"]);
    if (!me) return reply.code(400).send({ error: "no_requester" });
    const rows = d.db.prepare("SELECT body FROM chain_loans WHERE requester = ? ORDER BY created_at DESC").all(me.key) as Array<{ body: string }>;
    return { loans: rows.map((r) => JSON.parse(r.body) as ChainLoanRecord) };
  });

  /** The requester's own place in the vault: every address they were admitted with, read live from the chain. */
  app.get("/me/pool-position", async (req, reply) => {
    const me = who(req.headers["x-sunshine-requester"]);
    if (!me) return reply.code(400).send({ error: "no_requester" });
    if (!d.chain) return reply.code(503).send({ error: "chain_off", message: CHAIN_DOWN });
    const rows = d.db.prepare("SELECT DISTINCT address FROM pool_admissions WHERE requester = ?").all(me.key) as Array<{ address: Address }>;
    try {
      const [pool, ...positions] = await Promise.all([d.chain.poolOnChain(), ...rows.map((r) => d.chain!.investorPosition(r.address))]);
      return { pool, positions };
    } catch (e) {
      return fail(reply, explain(e));
    }
  });

  app.post<{ Body: { address: Address; amountUsd: number } }>(
    "/pool/admit",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["address", "amountUsd"],
          properties: { address, amountUsd: { type: "number", minimum: 100, maximum: 1_000_000 } },
        },
      },
    },
    async (req, reply) => {
      const me = who(req.headers["x-sunshine-requester"]);
      if (!me) return reply.code(400).send({ error: "no_requester", message: "Allocating needs a verified chat sender." });
      if (!d.chain) return reply.code(503).send({ error: "chain_off", message: CHAIN_DOWN });
      const { address: investor, amountUsd } = req.body;
      const createdAt = new Date().toISOString();
      // What the agent acted on, hashed for the guard's record.
      const reasoningHash = `0x${createHash("sha256").update(JSON.stringify({ kind: "ADMIT_INVESTOR", requester: me.key, investor, amountUsd, createdAt })).digest("hex")}` as Hex;
      try {
        const a = await d.chain.admitInvestor({ investor, capUsd: amountUsd, reasoningHash });
        const body = { ...a, requester: me.key, address: investor, amountUsd, createdAt, pool: d.chain.d.contracts.pool, usdc: d.chain.d.contracts.usdc };
        d.db.prepare("INSERT INTO pool_admissions (proposal_id, requester, address, created_at, body) VALUES (?, ?, ?, ?, ?)").run(a.proposalId, me.key, investor, createdAt, JSON.stringify(body));
        if (a.needsCosign) {
          if (d.adminChatId) {
            await d.notifier.send(d.adminChatId, `🟡 Investor review · proposal #${a.proposalId}\n${money(amountUsd)} allowance for ${investor.slice(0, 6)}…${investor.slice(-4)}\nOver the $25,000 threshold: needs an approver co-sign on PolicyGuard.`);
          }
          return { ...body, message: `Allocations over $25,000 need a team review, so your request for ${money(amountUsd)} is queued (proposal #${a.proposalId}). Nothing was taken.` };
        }
        return {
          ...body,
          message: [
            `Your address ${investor} is admitted to the pool for up to ${money(amountUsd)} in test USDC (mUSDC). Nothing has moved yet.`,
            "To deposit from your wallet, two steps:",
            `1. Approve the pool ${d.chain.d.contracts.pool} to spend ${money(amountUsd)} mUSDC (token ${d.chain.d.contracts.usdc}).`,
            `2. Call deposit on the pool for ${money(amountUsd)} to your own address. You receive sSUN pool shares.`,
            "This is a testnet demo: no real money.",
          ].join("\n"),
        };
      } catch (e) {
        return fail(reply, e);
      }
    },
  );
}
