import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Chain, bytes32Of } from "../src/chain.js";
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

async function setup(withChain = true) {
  const notifier = new MemoryNotifier();
  const { app } = await buildServer({
    env: { port: 0, host: "127.0.0.1", apiToken: "t", dataDir: mkdtempSync(join(tmpdir(), "sunshine-chain-")), offline: true, adminChatId: ADMIN },
    notifier,
    chain: withChain ? chain : null,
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
  return { app, notifier, quote, sign, acceptAndApprove };
}

describe.skipIf(!hasFoundry)("on-chain agreements and pool admission (step 3.6)", () => {
  it("no agreement until the quote is accepted and the admin group approves", async () => {
    const s = await setup();
    expect((await s.sign()).json().error).toBe("not_accepted");
    await s.app.inject({ method: "POST", url: `/me/quotes/${s.quote.quoteId}/accept`, headers: as(ME) });
    const r = await s.sign();
    expect(r.statusCode).toBe(409);
    expect(r.json().message).toMatch(/still with the team for review[\s\S]*Nothing was taken/);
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

  it("site ids fit in bytes32 as text", () => {
    expect(bytes32Of("abuja-001")).toMatch(/^0x6162756a612d3030310+$/);
    expect(bytes32Of("x".repeat(40))).toHaveLength(66);
  });
});
