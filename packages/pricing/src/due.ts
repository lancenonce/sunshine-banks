import type { WeatherFlexConfig } from "@sunshine/shared";

/**
 * Spec §4.6: the weather-flexed monthly payment.
 *
 *   W < 1: Due = I × max(W, floor); the relief goes into the weather balance
 *   W ≥ 1: Due = I + min(balance, I × (W − 1)); the catch-up comes out of the balance
 *   the balance accrues at the loan's monthly rate, is capped at balanceCapInstallments × I,
 *   and whatever is left at the end of the tenor is paid over at most maxExtensionMonths.
 *
 * Pure and in USD. Amounts are rounded to 6 decimals (USDC units) so the TypeScript and the
 * later Solidity version agree to the unit.
 */

export interface DueInputs {
  /** The level instalment I, USD. */
  installmentUsd: number;
  tenorMonths: number;
  /** APR / 12. */
  monthlyRate: number;
  /** 1-based epoch (billing month) being closed. Epochs after the tenor are extension months. */
  epoch: number;
  /** Weather balance carried in from the previous epoch, USD. */
  weatherBalanceUsd: number;
  /** Weather index for this epoch (1.00 = typical). Needed during the tenor unless the flex is suspended. */
  W?: number;
  /** Meter silent > 7 days (spec §4.7): no weather flex, the fixed instalment is due. */
  flexSuspended?: boolean;
}

export type DuePhase = "term" | "extension" | "done";

export interface DueResult {
  epoch: number;
  phase: DuePhase;
  W: number | null;
  installmentUsd: number;
  /** Interest the weather balance earned this epoch. */
  interestUsd: number;
  /** Cloudy-month relief moved into the balance (lowers the payment). */
  reliefUsd: number;
  /** Sunny-month catch-up taken out of the balance (raises the payment). */
  catchUpUsd: number;
  /** Interest that would have taken the balance over its cap: paid now instead. */
  overCapUsd: number;
  dueUsd: number;
  weatherBalanceBeforeUsd: number;
  weatherBalanceAfterUsd: number;
  weatherBalanceCapUsd: number;
  /** Plain-language rule that applied, for Show math and /why. */
  rule: string;
}

const usd6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** Throws a RangeError if W is outside the oracle's sanity bounds (spec §4.6.1). */
export function checkWeatherIndex(W: number, cfg: WeatherFlexConfig): void {
  if (!Number.isFinite(W) || W < cfg.wMin || W > cfg.wMax) {
    throw new RangeError(`weather index W=${W} is outside [${cfg.wMin}, ${cfg.wMax}]; the oracle rejects it`);
  }
}

export function dueForEpoch(inp: DueInputs, cfg: WeatherFlexConfig): DueResult {
  const I = inp.installmentUsd;
  const r = inp.monthlyRate;
  const b0 = inp.weatherBalanceUsd;
  if (!(Number.isFinite(I) && I >= 0)) throw new RangeError("installmentUsd must be >= 0");
  if (!(Number.isFinite(r) && r >= 0)) throw new RangeError("monthlyRate must be >= 0");
  if (!(Number.isFinite(b0) && b0 >= 0)) throw new RangeError("weatherBalanceUsd must be >= 0");
  if (!Number.isInteger(inp.tenorMonths) || inp.tenorMonths <= 0) throw new RangeError("tenorMonths must be a positive integer");
  if (!Number.isInteger(inp.epoch) || inp.epoch < 1) throw new RangeError("epoch must be an integer >= 1");

  const cap = usd6(cfg.balanceCapInstallments * I);
  const interest = usd6(b0 * r);
  let accrued = b0 + interest;
  const base = {
    epoch: inp.epoch,
    installmentUsd: I,
    interestUsd: interest,
    weatherBalanceBeforeUsd: b0,
    weatherBalanceCapUsd: cap,
  };

  // After the tenor: pay the remaining balance off evenly over what's left of the extension.
  if (inp.epoch > inp.tenorMonths) {
    const k = inp.epoch - inp.tenorMonths;
    const left = cfg.maxExtensionMonths - k + 1;
    if (accrued <= 0 || left <= 0) {
      const due = usd6(accrued);
      return {
        ...base,
        phase: "done",
        W: null,
        reliefUsd: 0,
        catchUpUsd: 0,
        overCapUsd: 0,
        dueUsd: due,
        weatherBalanceAfterUsd: 0,
        rule: due > 0 ? "after the extension: the whole remaining weather balance is due" : "loan complete: nothing due",
      };
    }
    const due = usd6(accrued / left);
    return {
      ...base,
      phase: "extension",
      W: null,
      reliefUsd: 0,
      catchUpUsd: 0,
      overCapUsd: 0,
      dueUsd: due,
      weatherBalanceAfterUsd: Math.max(0, usd6(accrued - due)),
      rule: `extension month ${k} of ${cfg.maxExtensionMonths}: weather balance paid off in ${left} equal part${left > 1 ? "s" : ""}`,
    };
  }

  // During the tenor. Interest never pushes the balance over its cap: the excess is paid now.
  const overCap = usd6(Math.max(0, accrued - cap));
  accrued = Math.min(accrued, cap);

  if (inp.flexSuspended) {
    return {
      ...base,
      phase: "term",
      W: inp.W ?? null,
      reliefUsd: 0,
      catchUpUsd: 0,
      overCapUsd: overCap,
      dueUsd: usd6(I + overCap),
      weatherBalanceAfterUsd: usd6(accrued),
      rule: "meter silent over 7 days: weather flex suspended, the fixed instalment is due",
    };
  }

  if (inp.W === undefined) throw new RangeError(`epoch ${inp.epoch} is in the tenor: W is required`);
  const W = inp.W;
  checkWeatherIndex(W, cfg);

  if (W < 1) {
    const wanted = I - I * Math.max(W, cfg.floor);
    const relief = usd6(Math.max(0, Math.min(wanted, cap - accrued)));
    const limited = relief < usd6(wanted);
    return {
      ...base,
      phase: "term",
      W,
      reliefUsd: relief,
      catchUpUsd: 0,
      overCapUsd: overCap,
      dueUsd: usd6(I - relief + overCap),
      weatherBalanceAfterUsd: Math.min(cap, usd6(accrued + relief)),
      rule:
        `cloudy month (W ${W.toFixed(2)}): payment ${W < cfg.floor ? `floored at ${Math.round(cfg.floor * 100)}%` : `cut to ${Math.round(W * 100)}%`} of I` +
        (limited ? `, limited because the weather balance is at its ${cfg.balanceCapInstallments}× I cap` : ""),
    };
  }

  const catchUp = usd6(Math.min(accrued, I * (W - 1)));
  return {
    ...base,
    phase: "term",
    W,
    reliefUsd: 0,
    catchUpUsd: catchUp,
    overCapUsd: overCap,
    dueUsd: usd6(I + catchUp + overCap),
    weatherBalanceAfterUsd: Math.max(0, usd6(accrued - catchUp)),
    rule:
      catchUp > 0
        ? `sunny month (W ${W.toFixed(2)}): ${usd6(accrued) <= catchUp ? "the whole" : "part of the"} weather balance is caught up`
        : `typical or sunny month (W ${W.toFixed(2)}): the plain instalment`,
  };
}

export interface ScheduleInputs {
  installmentUsd: number;
  tenorMonths: number;
  monthlyRate: number;
  /** One W per tenor month; null = meter silent (flex suspended). */
  weather: Array<number | null>;
}

export interface Schedule {
  rows: DueResult[];
  totalDueUsd: number;
  totalInterestUsd: number;
  /** Months after the tenor that had something due. */
  extensionMonthsUsed: number;
  finalWeatherBalanceUsd: number;
}

/** Runs the whole loan, tenor plus extension, through dueForEpoch. */
export function paymentSchedule(inp: ScheduleInputs, cfg: WeatherFlexConfig): Schedule {
  if (inp.weather.length !== inp.tenorMonths) throw new RangeError("weather needs exactly one entry per tenor month");
  const rows: DueResult[] = [];
  let balance = 0;
  for (let epoch = 1; epoch <= inp.tenorMonths + cfg.maxExtensionMonths; epoch++) {
    const w = epoch <= inp.tenorMonths ? inp.weather[epoch - 1] : undefined;
    const row = dueForEpoch(
      {
        installmentUsd: inp.installmentUsd,
        tenorMonths: inp.tenorMonths,
        monthlyRate: inp.monthlyRate,
        epoch,
        weatherBalanceUsd: balance,
        W: w ?? undefined,
        flexSuspended: w === null,
      },
      cfg,
    );
    rows.push(row);
    balance = row.weatherBalanceAfterUsd;
  }
  const sum = (f: (r: DueResult) => number) => usd6(rows.reduce((s, r) => s + f(r), 0));
  return {
    rows,
    totalDueUsd: sum((r) => r.dueUsd),
    totalInterestUsd: sum((r) => r.interestUsd),
    extensionMonthsUsed: rows.filter((r) => r.phase === "extension" && r.dueUsd > 0).length,
    finalWeatherBalanceUsd: balance,
  };
}
