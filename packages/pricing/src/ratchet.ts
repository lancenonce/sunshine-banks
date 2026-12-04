import type { RatchetConfig } from "@sunshine/shared";

/**
 * Spec §4.7: the rate ratchet. Driven by the meter (PR, self-consumption) and lateness,
 * never by the weather-flexed payment. Reviewed every reviewEveryEpochs (yearly; demo every 3).
 */

export interface EpochPerformance {
  epoch: number;
  /** Performance ratio A / E_exp; null if the meter gave too little data. */
  pr: number | null;
  /** Self-consumption ratio; null if unknown. */
  scr: number | null;
  /** Weather index for the epoch; null if none. */
  W: number | null;
  /** Days the epoch's payment was late (0 = on time). */
  daysLate: number;
  /** Poor PR caused by a warranty fault (installer's problem, not the borrower's). */
  warrantyCause?: boolean;
  /** Longest stretch the meter was silent in this epoch, days. */
  meterSilentDays?: number;
}

/** Carried between reviews. All values are APR fractions (0.005 = 0.5%). */
export interface RatchetState {
  discount: number;
  prPenalty: number;
  latePenalty: number;
}

export const NO_RATCHET: RatchetState = { discount: 0, prPenalty: 0, latePenalty: 0 };

export interface RatchetChange {
  rule: string;
  delta: number;
}

export interface RatchetReview {
  quotedApr: number;
  aprBefore: number;
  aprAfter: number;
  state: RatchetState;
  changes: RatchetChange[];
}

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;
const pctPts = (x: number) => `${x > 0 ? "+" : ""}${(x * 100).toFixed(2)}%`;

export function aprWithRatchet(quotedApr: number, s: RatchetState): number {
  return round6(quotedApr - s.discount + s.prPenalty + s.latePenalty);
}

export function isReviewEpoch(epoch: number, cfg: RatchetConfig, demo = true): boolean {
  const every = demo ? cfg.reviewEveryEpochsDemo : cfg.reviewEveryEpochsProduction;
  return epoch > 0 && epoch % every === 0;
}

/** Per-epoch effects that don't wait for a review. */
export function epochFlags(p: EpochPerformance, cfg: RatchetConfig): { maintenanceTicket: boolean; flexSuspended: boolean } {
  return {
    // Poor output in good sun points at the hardware: ticket the installer. Never lowers the payment.
    maintenanceTicket: p.pr !== null && p.pr < cfg.prPoor && p.W !== null && p.W >= 1,
    flexSuspended: (p.meterSilentDays ?? 0) > cfg.silentDays,
  };
}

function longestPoorRun(window: EpochPerformance[], cfg: RatchetConfig): number {
  let run = 0;
  let best = 0;
  for (const p of window) {
    run = p.pr !== null && p.pr < cfg.prPoor && !p.warrantyCause ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return best;
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** Reviews the epochs since the last review and returns the new rate. */
export function reviewRate(quotedApr: number, prev: RatchetState, window: EpochPerformance[], cfg: RatchetConfig): RatchetReview {
  const changes: RatchetChange[] = [];
  let { discount, prPenalty, latePenalty } = prev;

  const avgPr = avg(window.flatMap((p) => (p.pr === null ? [] : [p.pr])));
  const avgScr = avg(window.flatMap((p) => (p.scr === null ? [] : [p.scr])));
  const maxLate = Math.max(0, ...window.map((p) => p.daysLate));

  const room = () => Math.max(0, cfg.discountCap - discount);
  if (avgPr !== null && avgPr >= cfg.prGood && maxLate <= cfg.lateGraceDays) {
    const d = Math.min(cfg.goodDiscount, room());
    if (d > 0) changes.push({ rule: `PR ${avgPr.toFixed(2)} ≥ ${cfg.prGood} and no payment over ${cfg.lateGraceDays} days late`, delta: -d });
    discount += d;
  }
  if (avgScr !== null && avgScr >= cfg.scrGood) {
    const d = Math.min(cfg.scrDiscount, room());
    if (d > 0) changes.push({ rule: `self-consumption ${Math.round(avgScr * 100)}% ≥ ${Math.round(cfg.scrGood * 100)}%`, delta: -d });
    discount += d;
  }

  const penaltyRoom = () => Math.max(0, cfg.penaltyCap - prPenalty - latePenalty);
  const run = longestPoorRun(window, cfg);
  const last = window.at(-1);
  if (run >= cfg.poorRunEpochs) {
    const d = Math.min(cfg.penaltyStep, penaltyRoom());
    if (d > 0) changes.push({ rule: `PR below ${cfg.prPoor} for ${run} epochs in a row (not a warranty fault)`, delta: d });
    prPenalty += d;
  } else if (prPenalty > 0 && last && last.pr !== null && last.pr >= cfg.prPoor) {
    changes.push({ rule: `PR back above ${cfg.prPoor}: low-performance penalty cured`, delta: -prPenalty });
    prPenalty = 0;
  }
  if (maxLate > cfg.lateSevereDays) {
    const d = Math.min(cfg.penaltyStep, penaltyRoom());
    if (d > 0) changes.push({ rule: `a payment was ${maxLate} days late (over ${cfg.lateSevereDays})`, delta: d });
    latePenalty += d;
  }

  const state = { discount: round6(discount), prPenalty: round6(prPenalty), latePenalty: round6(latePenalty) };
  return { quotedApr, aprBefore: aprWithRatchet(quotedApr, prev), aprAfter: aprWithRatchet(quotedApr, state), state, changes };
}

/** One line per change, for Show math. */
export function describeReview(r: RatchetReview): string {
  if (!r.changes.length) return `Rate unchanged at ${(r.aprAfter * 100).toFixed(2)}%.`;
  const lines = r.changes.map((c) => `${pctPts(c.delta)}: ${c.rule}`);
  return `${lines.join("; ")}. Rate ${(r.aprBefore * 100).toFixed(2)}% → ${(r.aprAfter * 100).toFixed(2)}%.`;
}
