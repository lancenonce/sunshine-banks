import { Type } from "typebox";
import type { PoolPosition, PoolReport, SunshineClient } from "../client.js";
import { failure, type ToolResult } from "./result.js";
import { SunshineApiError } from "../client.js";
import { requesterFrom, type RequesterContext } from "./remote.js";

/** Investor read tool (spec §7B.4, §4.10). Pool-level only: no borrower is named. */
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;

export function poolText(r: PoolReport): string {
  const y = r.yield;
  const realised = y.label === "realised" && y.realised.value !== null;
  const p = y.projected;
  const empty = r.loans.active === 0;
  const lines = [
    empty
      ? realised
        ? `No active loans right now, so nothing in the pool is earning. Finished loans returned ${pct(y.realised.value!)} (realised over ${y.realised.epochs} months).`
        : "No active loans right now, so nothing in the pool is earning and there is no yield to report yet."
      : realised
      ? `Senior yield: ${pct(y.realised.value!)} realised over ${y.realised.epochs} months (projected ${pct(p.projected)}).`
      : `Senior yield: ${pct(p.projected)} PROJECTED (only ${r.historyEpochs} months of history; it becomes "realised" after 3).`,
    ...(empty ? [] : [`How it's built: loans earn ${pct(p.grossYield)} after expected losses, minus servicing ${pct(p.servicing)}, Sereel fee ${pct(p.sereelFee)}, ` +
      `FX reserve ${pct(p.fxReserveDrag)} and cash buffer ${pct(p.liquidityDrag)} = ${pct(p.projected)}.`]),
    `Assumptions: ${p.assumptions.join("; ")}.`,
    `Pool: ${r.loans.active} active loans, ${usd(r.principalOutstandingUsd)} outstanding, ${r.sitesOnline} systems reporting now.`,
    `Weather drag: ${usd(r.weatherBalanceUsd)} deferred by cloudy months (${r.weatherDragMonths} months of instalments), recovered in sunny months.`,
    `FX reserve: ${usd(r.fxReserveUsd)}. Maintenance tickets: ${r.maintenanceTickets}.`,
    `Arrears: ${r.arrears.count} (${r.arrears.note}). Tranches: ${r.tranches.note}.`,
    "",
    `Relay these figures exactly.${realised ? "" : ' Always call the yield "projected".'} This is not investment advice.`,
  ];
  return lines.join("\n");
}

const usd2 = (x: number) => `$${x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** The user's own vault position, as read from the chain. */
export function positionText(p: PoolPosition): string {
  const lines = [
    "",
    "Your position, read from the chain just now:",
    `Vault (on chain): ${usd2(p.pool.navUsd)} total, ${usd2(p.pool.cashUsd)} cash, ${usd2(p.pool.lentUsd)} lent to customers.`,
  ];
  if (!p.positions.length) {
    lines.push("You haven't allocated from this chat yet, so there is no deposit to look for.");
    return lines.join("\n");
  }
  for (const x of p.positions) {
    if (x.shares > 0) {
      lines.push(
        `${short(x.address)}: DEPOSIT RECEIVED. It holds ${x.shares.toLocaleString("en-US", { maximumFractionDigits: 2 })} sSUN shares worth ${usd2(x.valueUsd)} in the vault.` +
          (x.allowanceLeftUsd > 0 ? ` It may still deposit up to ${usd2(x.allowanceLeftUsd)} more.` : ""),
      );
    } else if (x.admitted) {
      lines.push(`${short(x.address)}: admitted for up to ${usd2(x.allowanceLeftUsd)}, but NO DEPOSIT has arrived yet (no sSUN shares).`);
    } else {
      lines.push(`${short(x.address)}: waiting for team review; not admitted yet, nothing deposited.`);
    }
  }
  lines.push("These are on-chain balances: state them as confirmed facts.");
  return lines.join("\n");
}

export function createPoolTool(client: SunshineClient, ctx: RequesterContext = {}) {
  const requester = requesterFrom(ctx);
  return {
    name: "sunshine_pool_report",
    label: "Pool report",
    description:
      "The Sunshine Banks investment pool: projected or realised senior yield with how it's calculated, loans, weather drag, reserves, arrears, " +
      "plus the user's own position read live from the chain (whether their deposit arrived, sSUN shares and their value). " +
      "The ONLY source of yield figures. Call it when they ask whether their deposit was received.",
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_id: string, _p: unknown, signal?: AbortSignal): Promise<ToolResult> {
      try {
        const r = await client.poolReport(signal);
        let text = poolText(r);
        let position: PoolPosition | undefined;
        if (requester) {
          try {
            position = await client.myPoolPosition(requester, signal);
            text += `\n${positionText(position)}`;
          } catch (e) {
            text += `\n\nYour position: couldn't read the chain right now (${e instanceof SunshineApiError ? e.message : (e as Error).message}). Say so; don't guess.`;
          }
        }
        return { content: [{ type: "text", text }], details: { ok: true, report: r, position } };
      } catch (e) {
        return failure("sunshine_pool_report", e instanceof SunshineApiError ? e.message : (e as Error).message);
      }
    },
  };
}
