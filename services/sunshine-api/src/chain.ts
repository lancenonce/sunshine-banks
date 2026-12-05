import { existsSync, readFileSync } from "node:fs";
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  http,
  keccak256,
  parseEventLogs,
  stringToHex,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { mnemonicToAccount, privateKeyToAccount, type HDAccount, type PrivateKeyAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { agreementBookAbi, decisionLogAbi, mockUSDCAbi, policyGuardAbi, sunshinePoolAbi } from "@sunshine/shared";

/**
 * The API's side of the contracts (step 3.6). Three keys, three jobs: AGENT proposes and records
 * decisions, APPROVER co-signs (relaying a human tap in the Telegram admin group: the API holds
 * this key for the demo; the device approver screen would take it over), ORACLE posts dues (3.7).
 * On Anvil the keys come from Anvil's public test mnemonic, so no real key is ever involved.
 */
export interface Deployment {
  chainId: number;
  epochSeconds: number;
  deployedAtBlock: number;
  contracts: { usdc: Address; pool: Address; agreementBook: Address; policyGuard: Address; decisionLog: Address };
  accounts: Record<string, Address | Address[]>;
  keyIndex: { agent: number; oracle: number; approver: number };
}

export const ANVIL_MNEMONIC = "test test test test test test test test test test test junk";
export const MARKET_CODE: Record<string, number> = { RW: 0, NG: 1 };

export class ChainError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const NOTHING_TAKEN = "Nothing was taken or changed.";
export const CHAIN_DOWN = `The test chain isn't running right now, so this can't go through. ${NOTHING_TAKEN}`;

export const usd6 = (usd: number) => BigInt(Math.round(usd * 1e6));
export const fromUsd6 = (v: bigint) => Number(v) / 1e6;
export const kindOf = (name: string) => keccak256(toHex(name));
/** Readable when it fits (site ids, quote ids), hashed when it doesn't. */
export const bytes32Of = (s: string): Hex => (new TextEncoder().encode(s).length <= 32 ? stringToHex(s, { size: 32 }) : keccak256(toHex(s)));

export interface LoanTerms {
  siteId: string;
  market: string;
  capexUsd: number;
  depositUsd: number;
  principalUsd: number;
  installmentUsd: number;
  apr: number;
  tenorMonths: number;
}

export interface OpenedLoan {
  loanId: number;
  proposalId: number;
  payBox: Address;
  cosigned: boolean;
  depositUsd6: string;
  txs: Hex[];
}

export interface Admission {
  proposalId: number;
  needsCosign: boolean;
  executed: boolean;
  txs: Hex[];
}

type Account = HDAccount | PrivateKeyAccount;

export interface ChainOptions {
  rpcUrl: string;
  deployment: Deployment;
  keys?: { agent?: Hex; oracle?: Hex; approver?: Hex };
}

export class Chain {
  readonly d: Deployment;
  readonly pub: PublicClient;
  private readonly accounts: { agent: Account; oracle: Account; approver: Account };
  private readonly rpcUrl: string;
  /** Writes go one at a time: the agent key is shared, and parallel sends would race for nonces. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(o: ChainOptions) {
    this.d = o.deployment;
    this.rpcUrl = o.rpcUrl;
    const chain = { ...foundry, id: o.deployment.chainId };
    this.pub = createPublicClient({ chain, transport: http(o.rpcUrl), pollingInterval: 200 }) as PublicClient; // Anvil mines instantly
    const pick = (key: Hex | undefined, index: number) => (key ? privateKeyToAccount(key) : mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: index }));
    this.accounts = {
      agent: pick(o.keys?.agent, o.deployment.keyIndex.agent),
      oracle: pick(o.keys?.oracle, o.deployment.keyIndex.oracle),
      approver: pick(o.keys?.approver, o.deployment.keyIndex.approver),
    };
  }

  /** From the environment: undefined (chain features off) when no deployment file is there. */
  static fromEnv(env: { rpcUrl: string; deploymentFile?: string; keys?: ChainOptions["keys"] }): Chain | undefined {
    if (!env.deploymentFile || !existsSync(env.deploymentFile)) return undefined;
    const deployment = JSON.parse(readFileSync(env.deploymentFile, "utf8")) as Deployment;
    return new Chain({ rpcUrl: env.rpcUrl, deployment, keys: env.keys });
  }

  address(role: "agent" | "oracle" | "approver"): Address {
    return this.accounts[role].address;
  }

  private wallet(role: "agent" | "oracle" | "approver") {
    return createWalletClient({ account: this.accounts[role], chain: { ...foundry, id: this.d.chainId }, transport: http(this.rpcUrl) });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** The chain answers and the contracts are there (an Anvil restart wipes them until redeployed). */
  async ready(): Promise<void> {
    let code: Hex | undefined;
    try {
      code = await this.pub.getCode({ address: this.d.contracts.policyGuard });
    } catch {
      throw new ChainError(503, "chain_down", CHAIN_DOWN);
    }
    if (!code || code === "0x") throw new ChainError(503, "not_deployed", `The test chain was restarted and the contracts aren't deployed yet. ${NOTHING_TAKEN}`);
  }

  /** EIP-681 link: a wallet opens it as "send this much mUSDC to this address". */
  eip681(to: Address, amount6: bigint): string {
    return `ethereum:${this.d.contracts.usdc}@${this.d.chainId}/transfer?address=${to}&uint256=${amount6}`;
  }

  private async send(role: "agent" | "oracle" | "approver", req: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }) {
    const w = this.wallet(role);
    // simulate first: a revert comes back with the contract's own error name.
    const { request } = await this.pub.simulateContract({ ...req, account: this.accounts[role] } as never);
    const hash = await w.writeContract(request as never);
    const receipt = await this.pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new ChainError(502, "tx_failed", `Transaction ${hash} failed. ${NOTHING_TAKEN}`);
    return { hash, receipt };
  }

  /** Propose → co-sign (the human already approved in Telegram) → execute → log the decision. */
  openLoan(p: { borrower: Address; terms: LoanTerms; cardHash: Hex; ref: string }): Promise<OpenedLoan> {
    return this.serial(async () => {
      await this.ready();
      const t = p.terms;
      const terms = {
        siteId: bytes32Of(t.siteId),
        market: MARKET_CODE[t.market] ?? 0,
        capexUsd6: usd6(t.capexUsd),
        depositUsd6: usd6(t.depositUsd),
        principalUsd6: usd6(t.principalUsd),
        installmentUsd6: usd6(t.installmentUsd),
        aprBps: Math.round(t.apr * 10_000),
        tenorEpochs: t.tenorMonths,
      };
      const data = encodeAbiParameters(
        [
          { type: "address" },
          {
            type: "tuple",
            components: [
              { name: "siteId", type: "bytes32" },
              { name: "market", type: "uint8" },
              { name: "capexUsd6", type: "uint128" },
              { name: "depositUsd6", type: "uint128" },
              { name: "principalUsd6", type: "uint128" },
              { name: "installmentUsd6", type: "uint128" },
              { name: "aprBps", type: "uint32" },
              { name: "tenorEpochs", type: "uint16" },
            ],
          },
        ],
        [p.borrower, terms],
      );
      const guard = { address: this.d.contracts.policyGuard, abi: policyGuardAbi } as const;
      const txs: Hex[] = [];
      try {
        const proposed = await this.send("agent", { ...guard, functionName: "propose", args: [kindOf("AGREEMENT"), data, p.cardHash] });
        txs.push(proposed.hash);
        const ev = parseEventLogs({ abi: policyGuardAbi, logs: proposed.receipt.logs, eventName: "Proposed" })[0]!;
        const proposalId = ev.args.id;
        const cosigned = ev.args.needsCosign;
        if (cosigned) txs.push((await this.send("approver", { ...guard, functionName: "cosign", args: [proposalId] })).hash);
        const executed = await this.send("agent", { ...guard, functionName: "execute", args: [proposalId] });
        txs.push(executed.hash);
        const done = parseEventLogs({ abi: policyGuardAbi, logs: executed.receipt.logs, eventName: "Executed" })[0]!;
        const loanId = done.args.result;
        txs.push((await this.send("agent", { address: this.d.contracts.decisionLog, abi: decisionLogAbi, functionName: "record", args: [kindOf("AGREEMENT"), p.ref, p.cardHash] })).hash);
        const payBox = (await this.pub.readContract({ address: this.d.contracts.agreementBook, abi: agreementBookAbi, functionName: "payBoxOf", args: [loanId] })) as Address;
        return { loanId: Number(loanId), proposalId: Number(proposalId), payBox, cosigned, depositUsd6: terms.depositUsd6.toString(), txs };
      } catch (e) {
        throw explain(e);
      }
    });
  }

  /** Whitelist an investor through the guard. Over the co-sign threshold it waits for a human. */
  admitInvestor(p: { investor: Address; capUsd: number; reasoningHash: Hex }): Promise<Admission> {
    return this.serial(async () => {
      await this.ready();
      const guard = { address: this.d.contracts.policyGuard, abi: policyGuardAbi } as const;
      const data = encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [p.investor, usd6(p.capUsd)]);
      try {
        const proposed = await this.send("agent", { ...guard, functionName: "propose", args: [kindOf("ADMIT_INVESTOR"), data, p.reasoningHash] });
        const ev = parseEventLogs({ abi: policyGuardAbi, logs: proposed.receipt.logs, eventName: "Proposed" })[0]!;
        if (ev.args.needsCosign) return { proposalId: Number(ev.args.id), needsCosign: true, executed: false, txs: [proposed.hash] };
        const executed = await this.send("agent", { ...guard, functionName: "execute", args: [ev.args.id] });
        return { proposalId: Number(ev.args.id), needsCosign: false, executed: true, txs: [proposed.hash, executed.hash] };
      } catch (e) {
        throw explain(e);
      }
    });
  }

  /** USDC waiting at an address (a loan's payment box). */
  async balanceOf(who: Address): Promise<bigint> {
    return (await this.pub.readContract({ address: this.d.contracts.usdc, abi: mockUSDCAbi, functionName: "balanceOf", args: [who] })) as bigint;
  }

  async terms(id: number) {
    return (await this.pub.readContract({ address: this.d.contracts.agreementBook, abi: agreementBookAbi, functionName: "terms", args: [BigInt(id)] })) as {
      installmentUsd6: bigint;
      aprBps: number;
      tenorEpochs: number;
    };
  }

  /** Book what arrived at the loan's payment address (permissionless; sent from the oracle key). */
  settle(id: number): Promise<Hex> {
    return this.serial(async () => {
      try {
        return (await this.send("oracle", { address: this.d.contracts.agreementBook, abi: agreementBookAbi, functionName: "settle", args: [BigInt(id)] })).hash;
      } catch (e) {
        throw explain(e);
      }
    });
  }

  /**
   * Anvil only makes a block when a transaction arrives, so on a quiet chain block.timestamp stops
   * at the last transaction and the contract thinks the month hasn't ended. Mine an empty block
   * to bring its clock up to now. Local Anvil only (chain id 31337); real chains keep making blocks.
   */
  private async catchUpClock() {
    if (this.d.chainId !== 31337) return;
    const latest = await this.pub.getBlock();
    if (Number(latest.timestamp) < Math.floor(Date.now() / 1000) - 1) await this.pub.request({ method: "evm_mine" } as never);
  }

  /** Post an ended month's due as the pricing engine computed it, with the weather index it used. */
  postDue(id: number, epoch: number, dueUsd: number, W: number, weatherBalanceUsd: number): Promise<Hex> {
    return this.serial(async () => {
      try {
        await this.catchUpClock();
        const args = [BigInt(id), BigInt(epoch), usd6(dueUsd), Math.round(W * 10_000), usd6(Math.max(0, weatherBalanceUsd))] as const;
        return (await this.send("oracle", { address: this.d.contracts.agreementBook, abi: agreementBookAbi, functionName: "postDue", args })).hash;
      } catch (e) {
        throw explain(e);
      }
    });
  }

  /** A loan as the book holds it (status 0 = no such loan). Amounts in USDC 6 dp. */
  async loan(id: number) {
    return (await this.pub.readContract({ address: this.d.contracts.agreementBook, abi: agreementBookAbi, functionName: "loan", args: [BigInt(id)] })) as {
      borrower: Address;
      payBox: Address;
      status: number;
      startEpoch: bigint;
      nextDueEpoch: bigint;
      depositPaid: bigint;
      outstanding: bigint;
      interestDue: bigint;
      arrears: bigint;
      credit: bigint;
      paidTotal: bigint;
    };
  }

  async poolOnChain() {
    await this.ready();
    const pool = { address: this.d.contracts.pool, abi: sunshinePoolAbi } as const;
    const [nav, cash] = await Promise.all([
      this.pub.readContract({ ...pool, functionName: "totalAssets" }) as Promise<bigint>,
      this.pub.readContract({ ...pool, functionName: "cash" }) as Promise<bigint>,
    ]);
    return { navUsd: fromUsd6(nav), cashUsd: fromUsd6(cash), lentUsd: fromUsd6(nav - cash) };
  }

  /** One investor address in the vault, read from the chain: admitted?, sSUN held and its value, allowance left. */
  async investorPosition(investor: Address) {
    await this.ready();
    const pool = { address: this.d.contracts.pool, abi: sunshinePoolAbi } as const;
    const [admitted, shares, allowance] = await Promise.all([
      this.pub.readContract({ ...pool, functionName: "admitted", args: [investor] }) as Promise<boolean>,
      this.pub.readContract({ ...pool, functionName: "balanceOf", args: [investor] }) as Promise<bigint>,
      this.pub.readContract({ ...pool, functionName: "depositAllowance", args: [investor] }) as Promise<bigint>,
    ]);
    const value = shares > 0n ? ((await this.pub.readContract({ ...pool, functionName: "convertToAssets", args: [shares] })) as bigint) : 0n;
    return { address: investor, admitted, shares: fromUsd6(shares), valueUsd: fromUsd6(value), allowanceLeftUsd: fromUsd6(allowance) };
  }
}

/** Contract errors in words a customer can be told; anything unknown stays generic. */
export function explain(e: unknown): Error {
  if (e instanceof ChainError) return e;
  if (e instanceof BaseError) {
    const revert = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    const name = revert?.data?.errorName;
    const args = (revert?.data?.args ?? []) as unknown[];
    if (name === "CapExceeded") {
      const which = String(args[0]);
      const limit = fromUsd6(BigInt(String(args[2] ?? 0)));
      const words: Record<string, string> = { principal: "the per-loan limit", epoch: "this month's lending limit", site: "the limit for one site" };
      return new ChainError(409, "cap_exceeded", `This is over ${words[which] ?? "a lending limit"} ($${limit.toLocaleString("en-US")}), so it can't be done automatically. A team member will review it. ${NOTHING_TAKEN}`);
    }
    if (name === "EnforcedPause") return new ChainError(503, "paused", `The team has paused automatic actions for now. ${NOTHING_TAKEN}`);
    if (name === "SiteHasLoan") return new ChainError(409, "site_has_loan", `This system already has a loan on the chain. ${NOTHING_TAKEN}`);
    if (name === "BelowReserve") return new ChainError(409, "pool_reserve", `The pool doesn't have enough free cash for this loan right now. ${NOTHING_TAKEN}`);
    if (name) return new ChainError(409, "reverted", `The contract refused this (${name}). ${NOTHING_TAKEN}`);
    if (/fetch failed|ECONNREFUSED|HTTP request failed/i.test(e.message)) return new ChainError(503, "chain_down", CHAIN_DOWN);
  }
  return e instanceof Error ? e : new Error(String(e));
}
