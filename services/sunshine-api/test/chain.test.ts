import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWalletClient, http, type Address } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { mockUSDCAbi } from "@sunshine/shared";
import { ANVIL_MNEMONIC, Chain, bytes32Of } from "../src/chain.js";
import { buildServer } from "../src/server.js";
import { MemoryNotifier } from "../src/telegram.js";

/**
 * Step 3.6 against a real Anvil: deploy with the same forge script as the demo, then drive the
 * API. Skipped when Foundry isn't installed.
 */
const hasFoundry = spawnSync("anvil", ["--version"]).status === 0 && spawnSync("forge", ["--version"]).status === 0;
const CONTRACTS = fileURLToPath(new URL("../../../contracts", import.meta.url));
const PORT = 8600 + Math.floor(Math.random() * 300);
const RPC = `http://127.0.0.1:${PORT}`;
const OUT = `deployments/test-${PORT}.json`;

const auth = { authorization: "Bearer t" };
const as = (who: string) => ({ ...auth, "x-sunshine-requester": who });
const ADMIN = "-1001234567890";
const ME = "telegram:1001";
const BORROWER = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc"; // Anvil #5
const INVESTOR = "0x90F79bf6EB2c4f870365E785982E1f101E93b906"; // Anvil #3

let anvil: ChildProcess | undefined;
let chain: Chain;

async function waitForRpc() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("anvil didn't start");
}

beforeAll(async () => {
  if (!hasFoundry) return;
  anvil = spawn("anvil", ["--port", String(PORT), "--silent"], { stdio: "ignore" });
  await waitForRpc();
  execFileSync("forge", ["script", "script/Deploy.s.sol", "--rpc-url", RPC, "--broadcast"], {
    cwd: CONTRACTS,
    env: { ...process.env, DEPLOYMENT_OUT: OUT },
    stdio: "ignore",
  });
  chain = Chain.fromEnv({ rpcUrl: RPC, deploymentFile: join(CONTRACTS, OUT) })!;
}, 120_000);

afterAll(() => {
  anvil?.kill();
  rmSync(join(CONTRACTS, OUT), { force: true });
});

/** API clock = wall clock + offset; advance() moves Anvil's block time by the same amount. */
let offset = 0;
const nowSec = () => Date.now() / 1000 + offset;
async function rpc(method: string, params: unknown[] = []) {
  await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
}
async function advance(sec: number) {
  offset += sec;
  await rpc("evm_increaseTime", [Math.ceil(sec)]);
  await rpc("evm_mine");
}
/** Send mUSDC from Anvil #5 (the demo borrower) to an address. */
async function payFromBorrower(to: Address, amount6: bigint) {
  const w = createWalletClient({ account: mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 5 }), chain: { ...foundry, id: 31337 }, transport: http(RPC) });
  const hash = await w.writeContract({ address: chain.d.contracts.usdc, abi: mockUSDCAbi, functionName: "transfer", args: [to, amount6] });
  await chain.pub.waitForTransactionReceipt({ hash });
}

async function setup(withChain = true) {
  const notifier = new MemoryNotifier();
  const { app, keeper } = await buildServer({
    env: { port: 0, host: "127.0.0.1", apiToken: "t", dataDir: mkdtempSync(join(tmpdir(), "sunshine-chain-")), offline: true, adminChatId: ADMIN },
    notifier,
    chain: withChain ? chain : null,
    now: nowSec,
    keeperIntervalMs: 0,
  });
  await app.ready();
  const quote = (
    await app.inject({
      method: "POST",
      url: "/quote",
      headers: auth,
      payload: { market: "NG", city: "Lagos", gridSpendLocalPerMonth: 60_000, generatorFuelLocalPerWeek: 30_000, loads: [{ name: "lights", count: 6 }, { name: "fridge" }, { name: "fan", count: 2 }], wantsBattery: true },
    })
  ).json();
  await app.inject({ method: "POST", url: "/workcards", headers: as(ME), payload: { tool: "sunshine_quote", title: "q", math: [], inputs: {}, refs: { quoteId: quote.quoteId } } });
  const sign = (who = ME, borrowerAddress = BORROWER) => app.inject({ method: "POST", url: "/agreements", headers: as(who), payload: { quoteId: quote.quoteId, borrowerAddress } });
  const acceptAndApprove = async () => {
    const a = (await app.inject({ method: "POST", url: `/me/quotes/${quote.quoteId}/accept`, headers: as(ME) })).json();
    await app.inject({ method: "POST", url: `/approvals/${a.approvalId}/decide`, headers: auth, payload: { decision: "approve", chatId: ADMIN, senderId: "777" } });
    return a;
  };
  return { app, keeper, notifier, quote, sign, acceptAndApprove };
}

describe.skipIf(!hasFoundry)("on-chain agreements and pool admission (step 3.6)", () => {
  it("no agreement until the quote is accepted and the admin group approves", async () => {
    const s = await setup();
    expect((await s.sign()).json().error).toBe("not_accepted");
    const bare = () => s.app.inject({ method: "POST", url: "/agreements", headers: as(ME), payload: { borrowerAddress: BORROWER } });
    expect((await bare()).json().error).toBe("not_accepted");
    await s.app.inject({ method: "POST", url: `/me/quotes/${s.quote.quoteId}/accept`, headers: as(ME) });
    const r = await s.sign();
    expect(r.statusCode).toBe(409);
    expect(r.json().message).toMatch(/still with the team for review[\s\S]*Nothing was taken/);
    expect((await bare()).json().error).toBe("awaiting_review"); // no quote named: the one they accepted
    expect((await s.sign("telegram:2002")).statusCode).toBe(404); // someone else's quote
  });

  it("approved: propose, co-sign, execute on PolicyGuard; payment address + deposit; logged; idempotent", async () => {
    const s = await setup();
    await s.acceptAndApprove();
    const r = await s.sign();
    expect(r.statusCode).toBe(200);
    const rec = r.json();
    expect(rec.loanId).toBeGreaterThan(0);
    expect(rec.cosigned).toBe(true); // first loans in a market always need the human
    expect(rec.txs).toHaveLength(4); // propose, cosign, execute, decision log
    expect(rec.depositUsd).toBeCloseTo(s.quote.quote.offer.price.depositUsd, 2);
    expect(rec.eip681).toBe(`ethereum:${chain.d.contracts.usdc}@31337/transfer?address=${rec.payBox}&uint256=${rec.depositUsd6}`);
    expect(rec.message).toMatch(/^Agreement #\d+ is on the test chain \(no real money\)[\s\S]*0x[0-9a-fA-F]{40}/);

    const loan = await chain.loan(rec.loanId);
    expect(loan.borrower).toBe(BORROWER);
    expect(loan.payBox).toBe(rec.payBox);
    expect(loan.status).toBe(1); // AwaitingDeposit

    // The guard's record carries the work card hash the agent acted on.
    const card = (await s.app.inject({ method: "GET", url: `/workcards/${s.quote.quoteId}`, headers: as(ME) })).json();
    const prop = (await chain.pub.readContract({ address: chain.d.contracts.policyGuard, abi: (await import("@sunshine/shared")).policyGuardAbi, functionName: "proposal", args: [BigInt(rec.proposalId)] })) as { reasoningHash: string; cosigner: string };
    expect(prop.reasoningHash).toBe(`0x${card.hash}`);
    expect(prop.cosigner).toBe(chain.address("approver"));

    const again = (await s.sign()).json();
    expect(again.loanId).toBe(rec.loanId);
    expect(again.message).toMatch(/already #\d+/);
    // The bot may leave the quote out: the chat's approved quote is used.
    const bare = await s.app.inject({ method: "POST", url: "/agreements", headers: as(ME), payload: { borrowerAddress: BORROWER } });
    expect(bare.json().loanId).toBe(rec.loanId);
    expect((await s.app.inject({ method: "GET", url: "/me/chain-loans", headers: as(ME) })).json().loans).toHaveLength(1);
  });

  it("an investor under $25,000 is admitted at once; over it waits for a co-sign and the admin group hears", async () => {
    const s = await setup();
    const ok = await s.app.inject({ method: "POST", url: "/pool/admit", headers: as("telegram:3003"), payload: { address: INVESTOR, amountUsd: 10_000 } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ executed: true, needsCosign: false });
    expect(ok.json().message).toMatch(/admitted to the pool for up to \$10,000\.00[\s\S]*Nothing has moved yet/);
    const allowance = await chain.pub.readContract({ address: chain.d.contracts.pool, abi: (await import("@sunshine/shared")).sunshinePoolAbi, functionName: "depositAllowance", args: [INVESTOR] });
    expect(allowance).toBeGreaterThanOrEqual(10_000_000_000n);

    // The bot reads the investor's place in the vault from the chain: admitted, nothing yet...
    const position = async () => (await s.app.inject({ method: "GET", url: "/me/pool-position", headers: as("telegram:3003") })).json();
    const before = await position();
    expect(before.positions).toEqual([expect.objectContaining({ address: INVESTOR, admitted: true, shares: 0, valueUsd: 0 })]);
    expect((await s.app.inject({ method: "GET", url: "/me/pool-position", headers: as("telegram:9999") })).json().positions).toEqual([]);
    // ...then the wallet deposits $4,000 and the position shows it.
    const { sunshinePoolAbi } = await import("@sunshine/shared");
    const w = createWalletClient({ account: mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 3 }), chain: { ...foundry, id: 31337 }, transport: http(RPC) });
    await chain.pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: chain.d.contracts.usdc, abi: mockUSDCAbi, functionName: "approve", args: [chain.d.contracts.pool, 4_000_000_000n] }) });
    await chain.pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: chain.d.contracts.pool, abi: sunshinePoolAbi, functionName: "deposit", args: [4_000_000_000n, INVESTOR] }) });
    const after = await position();
    expect(after.positions[0].valueUsd).toBeCloseTo(4_000, 0);
    expect(after.positions[0].shares).toBeGreaterThan(0);
    expect(after.positions[0].allowanceLeftUsd).toBeCloseTo(before.positions[0].allowanceLeftUsd - 4_000, 2);
    expect(after.pool.navUsd).toBeCloseTo(before.pool.navUsd + 4_000, 2);

    const big = (await s.app.inject({ method: "POST", url: "/pool/admit", headers: as("telegram:3003"), payload: { address: INVESTOR, amountUsd: 30_000 } })).json();
    expect(big).toMatchObject({ executed: false, needsCosign: true });
    expect(big.message).toMatch(/over \$25,000 need a team review[\s\S]*Nothing was taken/);
    expect(s.notifier.sent.at(-1)!.text).toMatch(/Investor review · proposal #\d+[\s\S]*0x90F7…b906/);
  });

  it("without a chain the answer is plain and nothing changes", async () => {
    const s = await setup(false);
    await s.acceptAndApprove();
    const r = await s.sign();
    expect(r.statusCode).toBe(503);
    expect(r.json().message).toMatch(/test chain isn't running[\s\S]*Nothing was taken/);
  });

  it("keeper: deposit books and activates, ended months get their due, payments and lateness reach the borrower", async () => {
    const s = await setup();
    await s.acceptAndApprove();
    const rec = (await s.sign()).json();
    const k = s.keeper!;
    expect((await k.tick()).settled).toEqual([]); // nothing paid yet

    await payFromBorrower(rec.payBox, BigInt(rec.depositUsd6));
    const r1 = await k.tick();
    expect(r1.settled).toEqual([rec.loanId]);
    expect(r1.told[0]).toMatch(new RegExp(`^✅ Deposit received for agreement #${rec.loanId}\\. Your solar loan is active`));
    expect(s.notifier.sent.at(-1)!.chatId).toBe("1001");
    let loan = await chain.loan(rec.loanId);
    expect(loan.status).toBe(2);

    // Month 1 ends: its due goes on chain (no metered site here: the instalment at typical weather).
    const t = await chain.terms(rec.loanId);
    await advance((Number(loan.startEpoch) + 1) * chain.d.epochSeconds - nowSec() + 1);
    const r2 = await k.tick();
    expect(r2.posted).toHaveLength(1);
    expect(r2.posted[0]).toMatchObject({ loanId: rec.loanId, epoch: Number(loan.startEpoch), W: 1 });
    expect(r2.posted[0]!.dueUsd).toBeCloseTo(Number(t.installmentUsd6) / 1e6, 6);
    expect((await chain.loan(rec.loanId)).arrears).toBe(t.installmentUsd6);
    expect((await k.tick()).posted).toEqual([]); // once only

    await payFromBorrower(rec.payBox, t.installmentUsd6);
    const r3 = await k.tick();
    expect(r3.told[0]).toMatch(/^✅ Payment of \$[\d.,]+ received for agreement #\d+\. Principal still owed: \$/);
    loan = await chain.loan(rec.loanId);
    expect(loan.arrears).toBe(0n);

    // Two months unpaid: both dues posted, the loan is late, the borrower hears once.
    await advance(2 * chain.d.epochSeconds);
    const r4 = await k.tick();
    expect(r4.posted).toHaveLength(2);
    expect((await chain.loan(rec.loanId)).status).toBe(3);
    expect(r4.told.join("\n")).toMatch(/is overdue: \$/);
    expect((await k.tick()).told).toEqual([]);
  });

  it("keeper on a metered site: the site's agreement moves to the quote's terms and the engine's due is posted", async () => {
    const s = await setup();
    // A real site, linked to this chat (as `pnpm customer add` + link code do).
    const site = (await s.app.inject({ method: "POST", url: "/sites", headers: auth, payload: { customerName: "Ada", city: "abuja", kwp: 2, batteryKwh: 5 } })).json().site;
    const { code } = (await s.app.inject({ method: "POST", url: `/sites/${site.siteId}/link-code`, headers: auth })).json();
    expect((await s.app.inject({ method: "POST", url: "/me/link", headers: as(ME), payload: { code } })).statusCode).toBe(200);

    await s.acceptAndApprove();
    const rec = (await s.sign()).json();
    expect(rec.siteId).toBe(site.siteId);
    await payFromBorrower(rec.payBox, BigInt(rec.depositUsd6));
    await s.keeper!.tick();
    const loan = await chain.loan(rec.loanId);
    const ag = (await s.app.inject({ method: "GET", url: `/agreements/AG-${site.siteId}`, headers: auth })).json();
    expect(ag.agreement.quoteId).toBe(s.quote.quoteId);
    expect(ag.agreement.startEpoch).toBe(Number(loan.startEpoch));

    // Month 1 ends with a demo cloudy W: the engine's 80% due is what goes on chain.
    await s.app.inject({ method: "POST", url: "/demo/weather", headers: auth, payload: { W: 0.7, siteId: site.siteId } });
    await advance((Number(loan.startEpoch) + 1) * chain.d.epochSeconds - nowSec() + 1);
    const r = await s.keeper!.tick();
    expect(r.posted).toHaveLength(1);
    expect(r.posted[0]!.W).toBe(0.7);
    expect(r.posted[0]!.source).toMatch(/^engine \(demo: set by the operator/);
    const month1 = (await s.app.inject({ method: "GET", url: `/agreements/AG-${site.siteId}`, headers: auth })).json().history[0];
    expect(r.posted[0]!.dueUsd).toBeCloseTo(month1.due.dueUsd, 6);
    expect((await chain.loan(rec.loanId)).arrears).toBe(BigInt(Math.round(month1.due.dueUsd * 1e6)));

    // What the bot's "what do I owe?" tool sees.
    const mine = (await s.app.inject({ method: "GET", url: "/me/agreement", headers: as(ME) })).json();
    expect(mine.onChain).toMatchObject({ loanId: rec.loanId, status: "active", payBox: rec.payBox });
    expect(mine.onChain.overdueUsd).toBeCloseTo(month1.due.dueUsd, 6);
  });

  it("public feed for the dashboard: pool figures and what happened, in words, no token needed", async () => {
    const s = await setup();
    const f = (await s.app.inject({ method: "GET", url: "/chain/feed" })).json();
    expect(f).toMatchObject({ enabled: true, up: true, chainId: 31337 });
    expect(f.pool.navUsd).toBeGreaterThanOrEqual(20_000); // the seed deposit at least
    expect(f.pool.lentUsd).toBeCloseTo(f.pool.navUsd - f.pool.cashUsd, 6);
    expect(f.decisions).toBeGreaterThan(0);
    const texts = f.events.map((e: { text: string }) => e.text).join("\n");
    expect(texts).toMatch(/Loan #\d+ opened for [\w-]+: \$[\d,.]+ over \d+ months at [\d.]+% · pays to 0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}/);
    expect(texts).toMatch(/Agent proposed #\d+: AGREEMENT · needs a human co-sign/);
    expect(texts).toMatch(/co-signed by the approver/);
    expect(texts).toMatch(/Decision logged: AGREEMENT Q-[\w-]+ · work card [0-9a-f]{8}…/);
    expect(texts).toMatch(/: month 1 due \$[\d,.]+ · weather W 0\.70 \(cloudy\)/); // loan months, not epoch numbers
    expect(texts).toMatch(/Demo investor 0x90F7…b906 admitted for up to \$10,000\.00/);
    expect(texts).toMatch(/Seed liquidity deposited \$20,000\.00 into the pool/);
    expect(texts).toMatch(/received from the borrower/);
    expect(texts).not.toMatch(/epoch \d+|month \d{5,}/);
    expect(texts).not.toMatch(/is now active/); // "active: the pool sent…" already says it
    expect(texts).not.toMatch(/telegram|1001/i); // no chat identities
    // Newest first.
    const blocks = f.events.map((e: { block: number }) => e.block);
    expect([...blocks].sort((a, b) => b - a)).toEqual(blocks);
    const off = await setup(false);
    expect((await off.app.inject({ method: "GET", url: "/chain/feed" })).json()).toMatchObject({ enabled: false });
  });

  it("site ids fit in bytes32 as text", () => {
    expect(bytes32Of("abuja-001")).toMatch(/^0x6162756a612d3030310+$/);
    expect(bytes32Of("x".repeat(40))).toHaveLength(66);
  });
});
