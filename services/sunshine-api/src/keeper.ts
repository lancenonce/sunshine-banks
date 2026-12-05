import type { AgreementBook } from "./agreements.js";
import type { Chain } from "./chain.js";
import type { Db } from "./db.js";
import type { QuoteStore } from "./quotes.js";
import type { ChainLoanRecord } from "./routes-chain.js";
import type { SiteStore } from "./sites.js";
import type { Notifier } from "./telegram.js";

/**
 * The keeper (step 3.7). Every few seconds, for each on-chain loan:
 *   1. books USDC that arrived at the loan's payment address (settle), and tells the borrower;
 *   2. posts each ended month's due on chain: the pricing engine's own weather-flexed figure
 *      from the API's agreement for that site, with the weather index it used.
 * When the deposit lands, the API's agreement for the site is re-opened on the quote's terms from
 * the loan's first month, so the dashboard, the bot and the chain all bill the same months.
 * A loan with no metered site gets the plain instalment at typical weather (W = 1).
 */
export const LOAN_STATUS = ["none", "awaiting deposit", "active", "delinquent", "defaulted", "repaid", "refunded"] as const;
const ACTIVE = 2;
const DELINQUENT = 3;
const DEFAULTED = 4;
const REPAID = 5;
/** At most this many months posted per loan per tick (a long-stopped keeper catches up over a few ticks). */
const MAX_POSTS_PER_TICK = 6;

export interface KeeperDeps {
  db: Db;
  chain: Chain;
  agreements: AgreementBook;
  sites: SiteStore;
  quotes: QuoteStore;
  notifier: Notifier;
  /** Seconds since the epoch (the API's clock; Anvil's block time follows the wall clock). */
  now: () => number;
  log: (msg: string) => void;
}

interface Tracked extends ChainLoanRecord {
  lastStatus?: number;
  lastPaidTotal?: string;
  /** The on-chain first month the site's API agreement was aligned to. */
  alignedStart?: number;
}

export interface KeeperReport {
  settled: number[];
  posted: Array<{ loanId: number; epoch: number; dueUsd: number; W: number; source: string }>;
  told: string[];
  errors: string[];
}

const money = (usd: number) => `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fromUsd6 = (v: bigint) => Number(v) / 1e6;

export class Keeper {
  private running = false;
  private quietSince = 0;

  constructor(private readonly d: KeeperDeps) {}

  private records(): Tracked[] {
    const rows = this.d.db.prepare("SELECT body FROM chain_loans ORDER BY loan_id").all() as Array<{ body: string }>;
    return rows.map((r) => JSON.parse(r.body) as Tracked);
  }

  private save(rec: Tracked) {
    this.d.db.prepare("UPDATE chain_loans SET body = ? WHERE quote_id = ?").run(JSON.stringify(rec), rec.quoteId);
  }

  private epoch(): number {
    return Math.floor(this.d.now() / this.d.chain.d.epochSeconds);
  }

  /** One pass. Never throws: a failing loan is reported and the rest carry on. */
  async tick(): Promise<KeeperReport> {
    const report: KeeperReport = { settled: [], posted: [], told: [], errors: [] };
    if (this.running) return report;
    this.running = true;
    try {
      try {
        await this.d.chain.ready();
      } catch (e) {
        // Say so once a minute at most, not every tick.
        if (this.d.now() - this.quietSince > 60) this.d.log(`keeper: chain unavailable (${(e as Error).message})`);
        this.quietSince = this.d.now();
        return report;
      }
      for (const rec of this.records()) {
        try {
          await this.keep(rec, report);
        } catch (e) {
          report.errors.push(`loan #${rec.loanId}: ${(e as Error).message}`);
          this.d.log(`keeper: loan #${rec.loanId}: ${(e as Error).message}`);
        }
      }
    } finally {
      this.running = false;
    }
    return report;
  }

  private async keep(rec: Tracked, report: KeeperReport) {
    const c = this.d.chain;
    let loan = await c.loan(rec.loanId);
    if (loan.status === 0) return; // chain was reset; the record is re-opened when the borrower asks again

    // 1. Book whatever arrived.
    if ((await c.balanceOf(rec.payBox)) > 0n) {
      await c.settle(rec.loanId);
      report.settled.push(rec.loanId);
      loan = await c.loan(rec.loanId);
    }

    // Active on chain: keep the API's agreement for the site lined up with it (no-op when it is;
    // re-aligns after `demo new-loan` or anything else re-opened the site's agreement).
    if (loan.status >= ACTIVE) {
      this.align(rec, Number(loan.startEpoch));
      rec.alignedStart = Number(loan.startEpoch);
    }

    // 2. Post every ended month, in order.
    const now = this.epoch();
    for (let i = 0; i < MAX_POSTS_PER_TICK; i++) {
      if (loan.status !== ACTIVE && loan.status !== DELINQUENT && loan.status !== DEFAULTED) break;
      const e = Number(loan.nextDueEpoch);
      if (e >= now) break;
      const due = await this.dueFor(rec, loan, e);
      if (!due) break; // the API hasn't closed that month yet: next tick
      await c.postDue(rec.loanId, e, due.dueUsd, due.W, due.weatherBalanceUsd);
      report.posted.push({ loanId: rec.loanId, epoch: e, ...due });
      loan = await c.loan(rec.loanId);
    }

    // 3. Tell the borrower what changed.
    const paid = loan.paidTotal.toString();
    const before = rec.lastStatus;
    const messages: string[] = [];
    if (before !== undefined && before < ACTIVE && loan.status >= ACTIVE) {
      const start = Math.max(0, Math.round(Number(loan.startEpoch) * c.d.epochSeconds - this.d.now()));
      messages.push(`✅ Deposit received for agreement #${rec.loanId}. Your solar loan is active; the first monthly payment is due after month 1 (starts in ${start}s in this demo). Pay to the same address: ${rec.payBox}`);
    } else if (rec.lastPaidTotal !== undefined && BigInt(paid) > BigInt(rec.lastPaidTotal)) {
      const got = fromUsd6(BigInt(paid) - BigInt(rec.lastPaidTotal));
      const ahead = loan.credit > 0n ? ` ${money(fromUsd6(loan.credit))} of it is paid ahead and covers the next months automatically as they're billed.` : "";
      messages.push(`✅ Payment of ${money(got)} received for agreement #${rec.loanId}. Principal still owed: ${money(fromUsd6(loan.outstanding))}.${ahead}`);
    }
    if (before !== undefined && before !== loan.status) {
      if (loan.status === DELINQUENT) messages.push(`Your payment for agreement #${rec.loanId} is overdue: ${money(fromUsd6(loan.arrears))}. Pay to ${rec.payBox} when you can, or reply here if you need help.`);
      if (loan.status === REPAID) messages.push(`🎉 Agreement #${rec.loanId} is fully repaid. The system is yours.`);
    }
    for (const m of messages) {
      const [channel, id] = rec.requester.split(":");
      if (channel === "telegram" && id) await this.d.notifier.send(id, m);
      report.told.push(m);
    }
    rec.lastStatus = loan.status;
    rec.lastPaidTotal = paid;
    this.save(rec);
  }

  /** Re-open the site's API agreement on the quote's terms from the loan's first month. */
  private align(rec: Tracked, startEpoch: number) {
    const site = this.d.sites.get(rec.siteId);
    if (!site) return;
    const current = this.d.agreements.forSite(site.siteId);
    if (current?.terms.quoteId === rec.quoteId && current.terms.startEpoch === startEpoch) return;
    this.d.agreements.removeForSite(site.siteId);
    this.d.agreements.open(site, this.d.quotes.get(rec.quoteId), startEpoch);
    this.d.log(`keeper: ${site.siteId} now bills on loan #${rec.loanId} from epoch ${startEpoch}`);
  }

  /** The month's due: the engine's figure for the site, else the instalment at typical weather. */
  private async dueFor(rec: Tracked, loan: Awaited<ReturnType<Chain["loan"]>>, epoch: number) {
    const a = this.d.agreements.forSite(rec.siteId);
    if (a && a.terms.quoteId === rec.quoteId && a.terms.startEpoch === Number(loan.startEpoch)) {
      this.d.agreements.catchUp(a);
      const k = epoch - a.terms.startEpoch + 1;
      const month = this.d.agreements.months(a.terms.agreementId).find((m) => m.k === k);
      if (month) {
        return { dueUsd: month.due.dueUsd, W: month.due.W ?? 1, weatherBalanceUsd: month.due.weatherBalanceAfterUsd, source: `engine (${month.performance.wSource})` };
      }
      // Past the API agreement's last month: fall through to what's still owed.
      if (k <= a.terms.tenorMonths + this.d.agreements.maxExtensionMonths()) return undefined;
    }
    const t = await this.d.chain.terms(rec.loanId);
    const owed = loan.outstanding + loan.interestDue + (loan.outstanding * BigInt(t.aprBps)) / 120_000n;
    const due = owed < t.installmentUsd6 ? owed : t.installmentUsd6;
    return { dueUsd: fromUsd6(due), W: 1, weatherBalanceUsd: 0, source: "instalment at typical weather (no metered site)" };
  }
}
