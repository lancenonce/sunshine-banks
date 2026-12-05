import { Type } from "typebox";
import type { MyAgreement, MySystem, SunshineClient } from "../client.js";
import { failure, type ToolResult } from "./result.js";
import { apiFailure, NO_PANEL_LINE, NO_SENDER, requesterFrom, type RequesterContext } from "./remote.js";

/**
 * Borrower read tools (spec §7B.4): the loan and the system's performance. Like the remote
 * tools they're built per turn and reach only the requester's own linked system: no tool takes
 * an agreement or site id, so a borrower can't read anyone else's loan.
 */
export const LOAN_TOOL_NAMES = ["sunshine_agreement_status", "sunshine_site_live"] as const;

const NoParams = Type.Object({}, { additionalProperties: false });
const pct = (x: number | null, d = 0) => (x === null ? "unknown" : `${(x * 100).toFixed(d)}%`);

/** Plain-language loan status; every number comes from the API. */
export function agreementText(a: MyAgreement): string {
  const t = a.agreement;
  const s = a.state;
  const cur = a.current;
  const rate = cur && "projectedFx" in cur && cur.projectedFx ? cur.projectedFx.chargedLocalPerUsd : t.fxLocalPerUsdAtStart;
  const local = (usd: number) => `${t.currencySymbol}${Math.round(usd * rate).toLocaleString("en-US")}`;
  const lines = [
    `${t.customerName}'s loan ${t.agreementId}: ${s.status === "complete" ? "fully repaid" : `month ${Math.min(s.monthsClosed + 1, t.tenorMonths)} of ${t.tenorMonths}`}.`,
    `Rate ${pct(s.apr, 2)}${s.apr !== t.apr ? ` (was ${pct(t.apr, 2)} at signing)` : ""}; regular payment about ${local(s.installmentUsd)} a month.`,
  ];
  if (cur?.phase === "not-started") lines.push(`The first billing month starts in ${cur.startsInSec} seconds.`);
  else if (cur && cur.projectedDue && cur.projectedFx) {
    lines.push(`This month so far: ${cur.projectedFx.dueLocal.toLocaleString("en-US", { maximumFractionDigits: 0 })} ${t.currencySymbol.trim()} due. ${cur.projectedDue.rule}.`);
    if (cur.projectedFx.capped) lines.push(`Currency protection applies: ${cur.projectedFx.rule}.`);
  }
  lines.push(
    s.weatherBalanceUsd > 0
      ? `Weather balance: ${local(s.weatherBalanceUsd)} carried from cloudy months, paid back gradually in sunny ones.`
      : "Weather balance: nothing carried over.",
  );
  const last = a.history.at(-1);
  if (last) {
    lines.push(`Last month (${last.k}): ${last.fx.dueLocal.toLocaleString("en-US", { maximumFractionDigits: 0 })} ${t.currencySymbol.trim()}. ${last.due.rule}.`);
    if (last.flexSuspended) lines.push("The meter was mostly offline that month, so the regular payment applied.");
  }
  const review = [...a.history].reverse().find((m) => m.ratchet);
  if (review?.ratchet) lines.push(`Latest rate review (month ${review.k}): ${review.ratchet.summary}`);
  if (s.maintenanceTickets.length) lines.push(`Maintenance requested from the installer after months ${s.maintenanceTickets.join(", ")}; this never raises the payment.`);
  const c = a.onChain;
  const r = a.review;
  if (r) {
    if (r.status === "approved" && !c) lines.push(`Team review: quote ${r.quoteId} is APPROVED. Next step: they send their public wallet address (0x…), then call sunshine_create_agreement to put it on chain.`);
    else if (r.status === "approved") lines.push(`Team review: quote ${r.quoteId} is approved.`);
    else if (r.status === "pending") lines.push(`Team review: quote ${r.quoteId} is still with the team. Nothing to do until they decide.`);
    else lines.push(`Team review: quote ${r.quoteId} was not approved.`);
  }
  if (c) {
    const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    lines.push(
      c.status === "awaiting deposit"
        ? `On chain: agreement #${c.loanId} is waiting for the deposit: ${usd(c.depositPaidUsd)} of ${usd(c.depositUsd)} received. Pay to ${c.payBox}.`
        : `On chain: agreement #${c.loanId} is ${c.status}. Deposit of ${usd(c.depositPaidUsd)} RECEIVED. Monthly payments received so far ${usd(c.paidTotalUsd)}; principal still owed ${usd(c.owedUsd)}${c.overdueUsd > 0 ? `; overdue ${usd(c.overdueUsd)}` : ""}${c.paidAheadUsd > 0 ? `; paid ahead ${usd(c.paidAheadUsd)}` : ""}. Payments go to ${c.payBox}.`,
    );
  }
  lines.push("", "Relay these figures exactly. In this demo one month lasts one minute.");
  return lines.join("\n");
}

/** Performance view: weather, PR, self-use, energy today. */
export function siteLiveText(s: MySystem): string {
  const p = s.performance;
  const lines = [`${s.site.customer.name}'s system: ${s.online ? "online" : "OFFLINE"}.`];
  if (s.panel === "missing") lines.push(NO_PANEL_LINE);
  if (p) {
    lines.push(`Weather this month: ${p.W.toFixed(2)}× a typical month (${p.wSource}).`);
    lines.push(
      p.pr === null
        ? "Panel performance: not enough meter data yet this month."
        : `Panel performance: ${p.pr.toFixed(2)} (0.80 or better is healthy${p.pr < 0.7 ? "; this is low, so the installer may be asked to check" : ""}).`,
    );
    lines.push(`Solar used at home this month: ${pct(p.scr)} (70% or more earns a rate discount at the next review).`);
    lines.push(`Meter reporting: ${pct(p.coverage)} of the month so far.`);
  }
  lines.push(`Today: ${(s.today.whProduced / 1000).toFixed(2)} kWh made, ${(s.today.whFromSolar / 1000).toFixed(2)} kWh of it used at home.`);
  lines.push("", "Relay these figures exactly. Payments follow the weather, never the meter; low performance only triggers maintenance.");
  return lines.join("\n");
}

export function createLoanTools(client: SunshineClient, ctx: RequesterContext) {
  const requester = requesterFrom(ctx);

  const agreementStatus = {
    name: "sunshine_agreement_status",
    label: "My loan",
    description:
      "The user's own solar loan: this month's payment so far and why, weather balance, current rate and any rate review, recent months. " +
      "Call when they ask what they owe, why a payment changed, or how their loan is going.",
    parameters: NoParams,
    async execute(_id: string, _p: unknown, signal?: AbortSignal): Promise<ToolResult> {
      if (!requester) return failure("sunshine_agreement_status", NO_SENDER);
      try {
        const a = await client.myAgreement(requester, signal);
        return { content: [{ type: "text", text: agreementText(a) }], details: { ok: true, agreement: a } };
      } catch (e) {
        return apiFailure("sunshine_agreement_status", e);
      }
    },
  };

  const siteLive = {
    name: "sunshine_site_live",
    label: "My solar performance",
    description:
      "How well the user's own panels are performing: this month's weather index, performance ratio, share of solar used at home, kWh today. " +
      "Use for performance questions; use sunshine_my_system for live power and appliances.",
    parameters: NoParams,
    async execute(_id: string, _p: unknown, signal?: AbortSignal): Promise<ToolResult> {
      if (!requester) return failure("sunshine_site_live", NO_SENDER);
      try {
        const s = await client.mySystem(requester, signal);
        return { content: [{ type: "text", text: siteLiveText(s) }], details: { ok: true, performance: s.performance ?? null, today: s.today } };
      } catch (e) {
        return apiFailure("sunshine_site_live", e);
      }
    },
  };

  return [agreementStatus, siteLive];
}
