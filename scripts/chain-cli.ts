/**
 * Operator commands for the test chain (step 3.6): play the borrower and the investor on stage
 * without a wallet app. Anvil only: the wallets are Anvil's public test accounts.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, http, type Address, type PublicClient } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { agreementBookAbi, mockUSDCAbi, sunshinePoolAbi } from "@sunshine/shared";

const MNEMONIC = "test test test test test test test test test test test junk";
const DEPLOYMENT = process.env.DEPLOYMENT_FILE ?? fileURLToPath(new URL("../contracts/deployments/anvil.json", import.meta.url));
const STATUS = ["none", "awaiting deposit", "active", "delinquent", "defaulted", "repaid", "refunded"];

interface Deployment {
  chainId: number;
  contracts: { usdc: Address; pool: Address; agreementBook: Address };
  accounts: { investor: Address; borrowers: Address[] };
}

function load() {
  if (!existsSync(DEPLOYMENT)) throw new Error("No contracts/deployments/anvil.json: start `anvil`, then `pnpm deploy:anvil`.");
  const d = JSON.parse(readFileSync(DEPLOYMENT, "utf8")) as Deployment;
  const chain = { ...foundry, id: d.chainId };
  const transport = http(process.env.RPC_URL ?? "http://127.0.0.1:8545");
  const pub = createPublicClient({ chain, transport, pollingInterval: 200 }) as PublicClient;
  const wallet = (index: number) => createWalletClient({ account: mnemonicToAccount(MNEMONIC, { addressIndex: index }), chain, transport });
  return { d, pub, wallet };
}

const usd = (v: bigint) => `$${(Number(v) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const to6 = (n: number) => BigInt(Math.round(n * 1e6));

interface LoanView {
  borrower: Address;
  payBox: Address;
  status: number;
  startEpoch: bigint;
  depositPaid: bigint;
  outstanding: bigint;
  arrears: bigint;
  credit: bigint;
  paidTotal: bigint;
}

async function readLoan(c: ReturnType<typeof load>, id: number) {
  const book = { address: c.d.contracts.agreementBook, abi: agreementBookAbi } as const;
  const l = (await c.pub.readContract({ ...book, functionName: "loan", args: [BigInt(id)] })) as LoanView;
  const t = (await c.pub.readContract({ ...book, functionName: "terms", args: [BigInt(id)] })) as { depositUsd6: bigint; installmentUsd6: bigint };
  return { l, t };
}

/** Send mUSDC from a test borrower wallet (Anvil #5 by default) to the loan's payment address, then book it. */
export async function pay(loanId: number, amountUsd?: number, from = 5) {
  const c = load();
  const { l, t } = await readLoan(c, loanId);
  if (l.status === 0) throw new Error(`No loan #${loanId} on this chain.`);
  const amount = amountUsd !== undefined ? to6(amountUsd) : l.status === 1 ? t.depositUsd6 - l.depositPaid : t.installmentUsd6;
  const w = c.wallet(from);
  const h1 = await w.writeContract({ address: c.d.contracts.usdc, abi: mockUSDCAbi, functionName: "transfer", args: [l.payBox, amount] });
  await c.pub.waitForTransactionReceipt({ hash: h1 });
  // settle() is permissionless; the keeper (3.7) does this by itself.
  const h2 = await w.writeContract({ address: c.d.contracts.agreementBook, abi: agreementBookAbi, functionName: "settle", args: [BigInt(loanId)] });
  await c.pub.waitForTransactionReceipt({ hash: h2 });
  console.log(`sent ${usd(amount)} mUSDC from Anvil #${from} to loan #${loanId} (${l.payBox}) and booked it`);
  await loan(loanId);
}

export async function loan(loanId: number) {
  const c = load();
  const { l } = await readLoan(c, loanId);
  if (l.status === 0) throw new Error(`No loan #${loanId} on this chain.`);
  console.log(`loan #${loanId}: ${STATUS[l.status]} · borrower ${l.borrower}`);
  console.log(`  deposit paid ${usd(l.depositPaid)} · owed ${usd(l.outstanding)} · overdue ${usd(l.arrears)} · paid ahead ${usd(l.credit)} · paid in total ${usd(l.paidTotal)}`);
  if (l.status >= 2) console.log(`  first month: epoch ${l.startEpoch}`);
}

/** Approve + deposit from the investor wallet (Anvil #3). Needs the investor bot's Allocate first. */
export async function invest(amountUsd: number) {
  const c = load();
  const me = c.d.accounts.investor;
  const amount = to6(amountUsd);
  const allowance = (await c.pub.readContract({ address: c.d.contracts.pool, abi: sunshinePoolAbi, functionName: "depositAllowance", args: [me] })) as bigint;
  if (allowance < amount) throw new Error(`${me} may deposit ${usd(allowance)} so far. Ask the investor bot to allocate first (over $25,000 needs a team co-sign).`);
  const w = c.wallet(3);
  await c.pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: c.d.contracts.usdc, abi: mockUSDCAbi, functionName: "approve", args: [c.d.contracts.pool, amount] }) });
  await c.pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: c.d.contracts.pool, abi: sunshinePoolAbi, functionName: "deposit", args: [amount, me] }) });
  console.log(`deposited ${usd(amount)} mUSDC from ${me}`);
  await status();
}

/** mUSDC and sSUN held by every demo wallet, the supplier and the pool. */
export async function balances() {
  const c = load();
  const pool = { address: c.d.contracts.pool, abi: sunshinePoolAbi } as const;
  const musdc = (who: Address) => c.pub.readContract({ address: c.d.contracts.usdc, abi: mockUSDCAbi, functionName: "balanceOf", args: [who] }) as Promise<bigint>;
  const ssun = (who: Address) => c.pub.readContract({ ...pool, functionName: "balanceOf", args: [who] }) as Promise<bigint>;
  const d = c.d as Deployment & { accounts: Deployment["accounts"] & { supplier?: Address; seed?: Address } };
  const rows: Array<[string, Address]> = [
    ["investor  #3", d.accounts.investor],
    ...d.accounts.borrowers.map((a, i) => [`borrower  #${5 + i}`, a] as [string, Address]),
    ...(d.accounts.supplier ? [["supplier  #8", d.accounts.supplier] as [string, Address]] : []),
    ...(d.accounts.seed ? [["seed      #9", d.accounts.seed] as [string, Address]] : []),
  ];
  for (const [label, who] of rows) {
    const [m, s] = await Promise.all([musdc(who), ssun(who)]);
    console.log(`${label}  ${who}  ${usd(m).padStart(12)} mUSDC${s > 0n ? `  ${usd(s)} in sSUN` : ""}`);
  }
  const nav = (await c.pub.readContract({ ...pool, functionName: "totalAssets" })) as bigint;
  const cash = (await c.pub.readContract({ ...pool, functionName: "cash" })) as bigint;
  console.log(`pool vault        ${c.d.contracts.pool}  ${usd(cash).padStart(12)} mUSDC cash · value ${usd(nav)} · lent ${usd(nav - cash)}`);
}

export async function status() {
  const c = load();
  const pool = { address: c.d.contracts.pool, abi: sunshinePoolAbi } as const;
  const nav = (await c.pub.readContract({ ...pool, functionName: "totalAssets" })) as bigint;
  const cash = (await c.pub.readContract({ ...pool, functionName: "cash" })) as bigint;
  const shares = (await c.pub.readContract({ ...pool, functionName: "balanceOf", args: [c.d.accounts.investor] })) as bigint;
  const count = (await c.pub.readContract({ address: c.d.contracts.agreementBook, abi: agreementBookAbi, functionName: "count" })) as bigint;
  console.log(`pool: value ${usd(nav)} · cash ${usd(cash)} · lent ${usd(nav - cash)} · loans ${count}`);
  console.log(`investor ${c.d.accounts.investor}: ${usd(shares)} in sSUN shares`);
  for (let i = 1; i <= Number(count); i++) await loan(i);
}
