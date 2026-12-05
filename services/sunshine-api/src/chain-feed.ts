import type { Address, Hex } from "viem";
import { hexToString } from "viem";
import { agreementBookAbi, decisionLogAbi, policyGuardAbi, sunshinePoolAbi } from "@sunshine/shared";
import { kindOf, type Chain } from "./chain.js";
import { LOAN_STATUS } from "./keeper.js";

/**
 * What happened on chain, in words, for the public dashboard (step 3.10). Everything here is
 * public on the chain anyway; addresses are shortened and no names are attached to them.
 */
export interface FeedEvent {
  block: number;
  logIndex: number;
  time: number;
  tx: Hex;
  source: "loan" | "guard" | "pool" | "decision";
  text: string;
  /** For the decision log: the work card hash, so anyone holding the card can check it. */
  hash?: string;
}

export interface ChainFeed {
  enabled: boolean;
  up?: boolean;
  message?: string;
  chainId?: number;
  block?: number;
  epochSeconds?: number;
  contracts?: Record<string, Address>;
  pool?: { navUsd: number; cashUsd: number; lentUsd: number; sharesUsd: number };
  loans?: { total: number; byStatus: Record<string, number> };
  decisions?: number;
  events?: FeedEvent[];
}

const KINDS = new Map<string, string>(["AGREEMENT", "ADMIT_INVESTOR", "QUOTE", "MEMORY"].map((k) => [kindOf(k), k]));
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const usd = (v: bigint) => `$${(Number(v) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const siteOf = (b: Hex) => {
  try {
    const s = hexToString(b, { size: 32 }).replace(/\0+$/, "");
    return /^[\x20-\x7e]+$/.test(s) ? s : short(b);
  } catch {
    return short(b);
  }
};

type AnyLog = { eventName: string; args: Record<string, unknown>; blockNumber: bigint; logIndex: number; transactionHash: Hex };

/** What the wording needs beyond the event itself. */
export interface FeedContext {
  /** Loan id → its first billing epoch, so months read as 1, 2, 3 rather than epoch numbers. */
  start: Map<string, number>;
  /** Loan id → status before this event (filled in history order). */
  before: Map<string, number>;
  /** Known demo accounts by lowercase address ("seed liquidity", "approver"). */
  names: Map<string, string>;
}

export function describe(source: FeedEvent["source"], l: AnyLog, ctx: FeedContext = { start: new Map(), before: new Map(), names: new Map() }): string | undefined {
  // Event args vary by event; each case reads the fields that event has.
  const a = l.args as Record<string, any>;
  const who = (addr: string) => ctx.names.get(addr.toLowerCase()) ?? `Investor ${short(addr)}`;
  const month = (id: unknown, epoch: unknown) => {
    const s0 = ctx.start.get(String(id));
    return s0 === undefined ? `epoch ${epoch}` : `month ${Number(epoch) - s0 + 1}`;
  };
  switch (`${source}:${l.eventName}`) {
    case "loan:Created": {
      const t = a.terms as unknown as { principalUsd6: bigint; tenorEpochs: number; aprBps: number; market: number };
      return `Loan #${a.id} opened for ${siteOf(a.siteId)}: ${usd(t.principalUsd6)} over ${t.tenorEpochs} months at ${(t.aprBps / 100).toFixed(2)}% · pays to ${short(a.payBox)}`;
    }
    case "loan:DepositReceived":
      return `Loan #${a.id}: deposit ${usd(a.amount)} received (${usd(a.totalDeposit)} so far)`;
    case "loan:Activated":
      return `Loan #${a.id} active: the pool sent ${usd(a.principal)} to the supplier; billing starts next month`;
    case "loan:DueComputed": {
      const W = Number(a.wBps) / 10_000;
      const sky = W < 0.95 ? "cloudy" : W > 1.05 ? "sunny" : "typical";
      return `Loan #${a.id}: ${month(a.id, a.epoch)} due ${usd(a.due)} · weather W ${W.toFixed(2)} (${sky})${BigInt(a.weatherBalance) > 0n ? ` · weather balance ${usd(a.weatherBalance)}` : ""}`;
    }
    case "loan:Received":
      return `Loan #${a.id}: ${usd(a.amount)} received from the borrower${BigInt(a.credit) > 0n ? ` (${usd(a.credit)} waiting for the next due)` : ""}`;
    case "loan:PaymentReceived":
      return `Loan #${a.id}: ${usd(a.amount)} applied to dues (interest ${usd(a.toInterest)}, principal ${usd(a.toPrincipal)}) · ${usd(a.outstanding)} principal still owed`;
    case "loan:StatusChanged": {
      const status = Number(a.status);
      // Awaiting → active is already told by "active: the pool sent…".
      if (status === 1 || (status === 2 && ctx.before.get(String(a.id)) === 1)) return undefined;
      return `Loan #${a.id} is now ${LOAN_STATUS[status] ?? status}`;
    }
    case "loan:Refunded":
      return `Loan #${a.id}: ${usd(a.amount)} returned to the borrower`;
    case "guard:Proposed":
      return `Agent proposed #${a.id}: ${KINDS.get(a.kind) ?? "action"}${a.needsCosign ? " · needs a human co-sign" : " · within automatic limits"}`;
    case "guard:Cosigned":
      return `Proposal #${a.id} co-signed by the approver ${short(a.approver)}`;
    case "guard:Rejected":
      return `Proposal #${a.id} rejected by the approver`;
    case "guard:Executed":
      return `Proposal #${a.id} executed (${KINDS.get(a.kind) ?? "action"})`;
    case "pool:Admitted":
      return `${who(a.investor)} admitted for up to ${usd(a.capUsd6)}`;
    case "pool:Deposit":
      return `${who(a.owner)} deposited ${usd(a.assets)} into the pool`;
    case "pool:Withdraw":
      return `${who(a.owner)} withdrew ${usd(a.assets)}`;
    case "decision:Decision":
      return `Decision logged: ${KINDS.get(a.kind) ?? "decision"} ${a.ref} · work card ${String(a.cardHash).slice(2, 10)}…`;
    default:
      return undefined;
  }
}

export class ChainFeedSource {
  private cache?: { at: number; feed: ChainFeed };
  private times = new Map<bigint, number>();

  constructor(
    private readonly chain: Chain | undefined,
    private readonly now: () => number = () => Date.now() / 1000,
  ) {}

  async feed(limit = 40): Promise<ChainFeed> {
    if (!this.chain) return { enabled: false, message: "No chain configured: start `anvil`, run `pnpm deploy:anvil`, restart the API." };
    if (this.cache && this.now() - this.cache.at < 2) return this.cache.feed;
    const feed = await this.build(limit).catch((e: Error) => ({ enabled: true, up: false, message: e.message }) as ChainFeed);
    this.cache = { at: this.now(), feed };
    return feed;
  }

  private async build(limit: number): Promise<ChainFeed> {
    const c = this.chain!;
    await c.ready();
    const fromBlock = BigInt(c.d.deployedAtBlock ?? 0);
    const get = (address: Address, abi: readonly unknown[]) => c.pub.getContractEvents({ address, abi: abi as never, fromBlock }) as Promise<AnyLog[]>;
    const [book, guard, pool, dlog] = await Promise.all([
      get(c.d.contracts.agreementBook, agreementBookAbi),
      get(c.d.contracts.policyGuard, policyGuardAbi),
      get(c.d.contracts.pool, sunshinePoolAbi),
      get(c.d.contracts.decisionLog, decisionLogAbi),
    ]);

    // Walk the loan history in order: first months, statuses before each change (cheap on a demo chain).
    const status = new Map<string, number>();
    const start = new Map<string, number>();
    const before = new Map<string, Map<string, number>>(); // log key → loan id → status before it
    for (const l of book) {
      const id = String(l.args.id);
      if (l.eventName === "Activated") start.set(id, Number(l.args.startEpoch));
      if (l.eventName === "StatusChanged") {
        before.set(`${l.transactionHash}:${l.logIndex}`, new Map([[id, status.get(id) ?? 0]]));
        status.set(id, Number(l.args.status));
      }
    }
    const acct = c.d.accounts as Record<string, string>;
    const names = new Map<string, string>([
      ...(acct.seed ? [[acct.seed.toLowerCase(), "Seed liquidity"] as [string, string]] : []),
      ...(acct.investor ? [[acct.investor.toLowerCase(), `Demo investor ${short(acct.investor)}`] as [string, string]] : []),
    ]);
    const byStatus: Record<string, number> = {};
    for (const s of status.values()) byStatus[LOAN_STATUS[s] ?? String(s)] = (byStatus[LOAN_STATUS[s] ?? String(s)] ?? 0) + 1;

    const tagged = [
      ...book.map((l) => ["loan", l] as const),
      ...guard.map((l) => ["guard", l] as const),
      ...pool.map((l) => ["pool", l] as const),
      ...dlog.map((l) => ["decision", l] as const),
    ]
      .sort(([, x], [, y]) => (x.blockNumber === y.blockNumber ? y.logIndex - x.logIndex : Number(y.blockNumber - x.blockNumber)))
      .flatMap(([source, l]) => {
        const text = describe(source, l, { start, before: before.get(`${l.transactionHash}:${l.logIndex}`) ?? new Map(), names });
        return text ? [{ source, l, text }] : [];
      })
      .slice(0, limit);

    for (const { l } of tagged) {
      if (!this.times.has(l.blockNumber)) this.times.set(l.blockNumber, Number((await c.pub.getBlock({ blockNumber: l.blockNumber })).timestamp));
    }
    const events: FeedEvent[] = tagged.map(({ source, l, text }) => ({
      block: Number(l.blockNumber),
      logIndex: l.logIndex,
      time: this.times.get(l.blockNumber)!,
      tx: l.transactionHash,
      source,
      text,
      ...(source === "decision" ? { hash: String(l.args.cardHash).slice(2) } : {}),
    }));

    const p = await c.poolOnChain();
    const supply = (await c.pub.readContract({ address: c.d.contracts.pool, abi: sunshinePoolAbi, functionName: "totalSupply" })) as bigint;
    return {
      enabled: true,
      up: true,
      chainId: c.d.chainId,
      block: Number(await c.pub.getBlockNumber()),
      epochSeconds: c.d.epochSeconds,
      contracts: c.d.contracts,
      pool: { ...p, sharesUsd: Number(supply) / 1e6 },
      loans: { total: status.size, byStatus },
      decisions: dlog.length,
      events,
    };
  }
}
