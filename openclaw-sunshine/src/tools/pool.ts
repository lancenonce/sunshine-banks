import { Type } from "typebox";
import type { PoolReport, SunshineClient } from "../client.js";
import { failure, type ToolResult } from "./result.js";
import { SunshineApiError } from "../client.js";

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

export function createPoolTool(client: SunshineClient) {
  return {
    name: "sunshine_pool_report",
    label: "Pool report",
    description:
      "The Sunshine Banks investment pool: projected or realised senior yield with how it's calculated, loans, weather drag, reserves, arrears. " +
      "The ONLY source of yield figures.",
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_id: string, _p: unknown, signal?: AbortSignal): Promise<ToolResult> {
      try {
        const r = await client.poolReport(signal);
        return { content: [{ type: "text", text: poolText(r) }], details: { ok: true, report: r } };
      } catch (e) {
        return failure("sunshine_pool_report", e instanceof SunshineApiError ? e.message : (e as Error).message);
      }
    },
  };
}
