import { describe, expect, it } from "vitest";
import { Value } from "typebox/value";
import { SunshineClient, type FetchLike, type MyAgreement, type PoolReport } from "../src/client.js";
import { agreementText, createLoanTools } from "../src/tools/loan.js";
import { createPoolTool, poolText, positionText } from "../src/tools/pool.js";
import { CreateAgreementParams, InvestorAmountParams, ProposeApprovalParams, createWriteTools, WRITE_TOOL_NAMES } from "../src/tools/writes.js";

interface Call {
  url: string;
  init: RequestInit;
}
const fakeApi =
  (status: number, body: unknown, calls: Call[] = []): FetchLike =>
  async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
const client = (f: FetchLike) => new SunshineClient({ apiBaseUrl: "http://api.test", apiToken: "tok" }, f);
const ATON = { requesterSenderId: "1001", messageChannel: "telegram" };
const header = (c: Call, h: string) => (c.init.headers as Record<string, string>)[h];
const ADDR = "0x" + "ab".repeat(20);

const agreement: MyAgreement = {
  agreement: { agreementId: "AG-abuja-001", customerName: "Aton", currencySymbol: "₦", principalUsd: 2747.5, apr: 0.2144, tenorMonths: 36, installmentUsd: 104.13, fxLocalPerUsdAtStart: 1500 },
  state: { status: "active", monthsClosed: 4, outstandingUsd: 2520.72, apr: 0.2069, installmentUsd: 103.15, weatherBalanceUsd: 20.83, maintenanceTickets: [] },
  current: {
    k: 5,
    phase: "term",
    endsInSec: 30,
    performance: { W: 0.7, wSource: "test", sunIndex: 0.7, coverage: 0.5, pr: 0.85, scr: 1 },
    projectedDue: { dueUsd: 82.52, weatherBalanceAfterUsd: 41.46, rule: "cloudy month (W 0.70): payment floored at 80% of I" },
    projectedFx: { dueLocal: 123_780, chargedLocalPerUsd: 1500, capped: false, rule: "" },
  },
  history: [
    {
      k: 3,
      performance: { W: 1, wSource: "test", sunIndex: 1, coverage: 1, pr: 0.85, scr: 1 },
      flexSuspended: false,
      maintenanceTicket: false,
      due: { dueUsd: 104.13, weatherBalanceAfterUsd: 0, rule: "typical or sunny month (W 1.00): the plain instalment" },
      fx: { dueLocal: 156_195, chargedLocalPerUsd: 1500, capped: false, rule: "" },
      ratchet: { summary: "-0.50%: PR 0.85 ≥ 0.8 …. Rate 21.44% → 20.69%." },
    },
  ],
};

const pool = (label: "projected" | "realised"): PoolReport => ({
  loans: { active: 1, complete: 0 },
  principalOutstandingUsd: 2520.72,
  weatherBalanceUsd: 0,
  weatherDragMonths: 0,
  fxReserveUsd: 44.4,
  maintenanceTickets: 0,
  sitesOnline: 1,
  historyEpochs: label === "realised" ? 4 : 1,
  yield: {
    label,
    projected: { projected: 0.1118, grossYield: 0.199, servicing: 0.02, sereelFee: 0.0044, fxReserveDrag: 0.05, liquidityDrag: 0.0124, assumptions: ["expected loss 4.0%"] },
    realised: { value: label === "realised" ? 0.124 : null, epochs: label === "realised" ? 4 : 1 },
  },
  arrears: { count: 0, note: "collected on chain from step 3.7" },
  tranches: { note: "on chain from step 3.3" },
});

describe("borrower loan tools: own system only", () => {
  it("take no parameters at all, so no agreement or site id can be passed", () => {
    for (const t of createLoanTools(client(fakeApi(200, {})), ATON)) {
      expect(Value.Check(t.parameters, {})).toBe(true);
      expect(Value.Check(t.parameters, { agreementId: "AG-lagos-001" })).toBe(false);
      expect(Value.Check(t.parameters, { siteId: "lagos-001" })).toBe(false);
    }
  });

  it("call /me/agreement as the verified sender; refuse without one", async () => {
    const calls: Call[] = [];
    const [status] = createLoanTools(client(fakeApi(200, agreement, calls)), ATON);
    const r = await status!.execute("t", {});
    expect(calls[0]!.url).toBe("http://api.test/me/agreement");
    expect(header(calls[0]!, "x-sunshine-requester")).toBe("telegram:1001");
    expect(r.details).toMatchObject({ ok: true });

    const none: Call[] = [];
    for (const t of createLoanTools(client(fakeApi(200, agreement, none)), { messageChannel: "telegram" })) {
      expect((await t.execute("t", {})).details).toMatchObject({ ok: false });
    }
    expect(none).toHaveLength(0);
  });

  it("explain the payment in the borrower's currency, with the reason", () => {
    const text = agreementText(agreement);
    expect(text).toContain("Aton's loan AG-abuja-001: month 5 of 36.");
    expect(text).toContain("Rate 20.69% (was 21.44% at signing); regular payment about ₦154,725 a month.");
    expect(text).toContain("This month so far: 123,780 ₦ due. cloudy month (W 0.70): payment floored at 80% of I.");
    expect(text).toMatch(/Weather balance: ₦31,245 carried from cloudy months/);
    expect(text).toMatch(/Latest rate review \(month 3\)/);
    expect(text).not.toContain("On chain");
  });

  it("add the on-chain loan when there is one", () => {
    const box = "0x" + "ab".repeat(20);
    const base = { loanId: 1, payBox: box, depositUsd: 290, depositPaidUsd: 0, owedUsd: 1160, overdueUsd: 0, paidAheadUsd: 0, paidTotalUsd: 0 };
    expect(agreementText({ ...agreement, onChain: { ...base, status: "awaiting deposit", depositPaidUsd: 100 } })).toContain(
      `On chain: agreement #1 is waiting for the deposit: $100.00 of $290.00 received. Pay to ${box}.`,
    );
    expect(agreementText({ ...agreement, onChain: { ...base, status: "delinquent", depositPaidUsd: 290, overdueUsd: 41.2, paidTotalUsd: 331.5 } })).toContain(
      `On chain: agreement #1 is delinquent. Deposit of $290.00 RECEIVED. Monthly payments received so far $331.50; principal still owed $1,160.00; overdue $41.20. Payments go to ${box}.`,
    );
  });

  it("says where the team review stands, and asks for the wallet once approved", () => {
    expect(agreementText({ ...agreement, review: { quoteId: "Q-1", status: "approved" } })).toMatch(/quote Q-1 is APPROVED\. Next step: they send their public wallet address/);
    expect(agreementText({ ...agreement, review: { quoteId: "Q-1", status: "pending" } })).toMatch(/still with the team/);
    expect(agreementText({ ...agreement, review: { quoteId: "Q-1", status: "rejected" } })).toMatch(/was not approved/);
  });
});

describe("investor pool report", () => {
  it("says PROJECTED until 3 months of history, then realised; shows how it's built", () => {
    expect(poolText(pool("projected"))).toMatch(/11\.2% PROJECTED/);
    expect(poolText(pool("projected"))).toMatch(/Always call the yield "projected"/);
    const real = poolText(pool("realised"));
    expect(real).toMatch(/12\.4% realised over 4 months \(projected 11\.2%\)/);
    expect(real).toMatch(/19\.9% after expected losses.*= 11\.2%/);
    expect(real).toMatch(/not investment advice/);
  });

  it("adds the investor's own on-chain position: received, not yet, or in review", () => {
    const pool = { navUsd: 70_000, cashUsd: 70_000, lentUsd: 0 };
    const got = positionText({ pool, positions: [{ address: ADDR, admitted: true, shares: 25_000, valueUsd: 25_000, allowanceLeftUsd: 0 }] });
    expect(got).toMatch(/read from the chain/);
    expect(got).toMatch(/0xabab…abab: DEPOSIT RECEIVED\. It holds 25,000 sSUN shares worth \$25,000\.00/);
    expect(got).toMatch(/Vault \(on chain\): \$70,000\.00 total/);
    expect(positionText({ pool, positions: [{ address: ADDR, admitted: true, shares: 0, valueUsd: 0, allowanceLeftUsd: 25_000 }] })).toMatch(/NO DEPOSIT has arrived yet/);
    expect(positionText({ pool, positions: [{ address: ADDR, admitted: false, shares: 0, valueUsd: 0, allowanceLeftUsd: 0 }] })).toMatch(/waiting for team review/);
    expect(positionText({ pool, positions: [] })).toMatch(/haven't allocated from this chat/);
  });

  it("with a sender, the pool report also reads GET /me/pool-position as that sender", async () => {
    const calls: Call[] = [];
    const f: FetchLike = async (url, init) => {
      calls.push({ url, init });
      const body = url.endsWith("/me/pool-position")
        ? { pool: { navUsd: 45_000, cashUsd: 45_000, lentUsd: 0 }, positions: [{ address: ADDR, admitted: true, shares: 25_000, valueUsd: 25_000, allowanceLeftUsd: 0 }] }
        : pool("projected");
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    };
    const r = await createPoolTool(client(f), ATON).execute("t", {});
    expect(calls[1]!.url).toBe("http://api.test/me/pool-position");
    expect(header(calls[1]!, "x-sunshine-requester")).toBe("telegram:1001");
    expect(r.content[0]!.text).toMatch(/DEPOSIT RECEIVED/);
  });

  it("calls GET /pool/report with the token and no requester", async () => {
    const calls: Call[] = [];
    await createPoolTool(client(fakeApi(200, pool("projected"), calls))).execute("t", {});
    expect(calls[0]!.url).toBe("http://api.test/pool/report");
    expect(header(calls[0]!, "authorization")).toBe("Bearer tok");
    expect(header(calls[0]!, "x-sunshine-requester")).toBeUndefined();
  });
});

describe("write tools: optional, strict, stubbed", () => {
  it("are the four spec write tools", () => {
    expect(createWriteTools(client(fakeApi(501, {})), ATON).map((t) => t.name)).toEqual([...WRITE_TOOL_NAMES]);
  });

  it("accept only public 0x addresses and well-formed ids; nothing extra", () => {
    expect(Value.Check(CreateAgreementParams, { quoteId: "Q-mi8x2k-ab12", borrowerAddress: ADDR })).toBe(true);
    expect(Value.Check(CreateAgreementParams, { quoteId: "Q-1", borrowerAddress: "0x123" })).toBe(false);
    expect(Value.Check(CreateAgreementParams, { quoteId: "Q-1", borrowerAddress: ADDR, privateKey: "abc" })).toBe(false);
    // A 64-hex private key is not an address.
    expect(Value.Check(InvestorAmountParams, { address: "0x" + "1".repeat(64), amountUsd: 100 })).toBe(false);
    expect(Value.Check(InvestorAmountParams, { address: ADDR, amountUsd: 10_000 })).toBe(true);
    expect(Value.Check(ProposeApprovalParams, { agreementId: "AG-abuja-001", reasoning: "short" })).toBe(false);
  });

  it("relay the API's 'not available yet' plainly while the chain isn't there", async () => {
    const calls: Call[] = [];
    const api = fakeApi(501, { error: "not_available_yet", message: "Investing in the pool isn't available yet in this demo. Nothing was taken or changed." }, calls);
    const admit = createWriteTools(client(api), ATON).find((t) => t.name === "sunshine_admit_investor")!;
    const r = await admit.execute("t", { address: ADDR, amountUsd: 10_000 });
    expect(r.details).toMatchObject({ ok: false });
    expect(r.content[0]!.text).toMatch(/isn't available yet[\s\S]*Nothing was taken/);
    expect(calls[0]!.url).toBe("http://api.test/pool/admit");
    expect(header(calls[0]!, "x-sunshine-requester")).toBe("telegram:1001");
  });
});
