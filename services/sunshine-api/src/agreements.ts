import {
  NO_RATCHET,
  annuityPayment,
  aprBuildUp,
  describeReview,
  dueForEpoch,
  epochFlags,
  expectedLoss,
  flatClimatology,
  fxLocalPayment,
  isReviewEpoch,
  nextFxAnchor,
  priceSystem,
  projectedSeniorYield,
  realisedYield,
  reviewRate,
  type DueResult,
  type FxPayment,
  type ProjectedYield,
  type RatchetChange,
  type RatchetState,
  type RealisedYield,
} from "@sunshine/pricing";
import type { Market, MarketsFile } from "@sunshine/shared";
import { tx, type Db } from "./db.js";
import { monthPerformance, type MonthPerformance, type WeatherIndex } from "./performance.js";
import type { StoredQuote } from "./quotes.js";
import type { SiteInfo, SiteStore } from "./sites.js";
import type { TelemetryStore } from "./telemetry.js";

/**
 * Loan agreements, billed month by month (spec §4.6–4.8) in SQLite.
 *
 * Off-chain until step 3.6: an agreement starts when its site is booked, the deposit is taken
 * as paid, and each month's due is taken as collected (payments and lateness arrive on chain
 * in step 3.7). Every month closes through the pricing engine: amortisation at the current
 * rate, weather-flexed due, FX cap, and a rate-ratchet review every 3 months.
 */

export interface AgreementTerms {
  agreementId: string;
  siteId: string;
  quoteId?: string;
  customerName: string;
  market: Market;
  currency: string;
  currencySymbol: string;
  /** Where the terms came from: the accepted quote, or market defaults for a hand-added site. */
  source: "quote" | "market-default" | "manual";
  capexUsd: number;
  depositUsd: number;
  principalUsd: number;
  /** Quoted APR; the live rate (after the ratchet) is in the state. */
  apr: number;
  tenorMonths: number;
  installmentUsd: number;
  expectedLoss: number;
  fxPremium: number;
  fxLocalPerUsdAtStart: number;
  /** Global billing-month index of month 1 (the month after booking). */
  startEpoch: number;
  createdAt: string;
}

export interface AgreementState {
  status: "active" | "complete";
  /** Last closed month, 1-based (0 = none yet). */
  monthsClosed: number;
  outstandingUsd: number;
  apr: number;
  installmentUsd: number;
  ratchet: RatchetState;
  weatherBalanceUsd: number;
  fxAnchorLocalPerUsd: number;
  fxReserveUsd: number;
  /** FX gap the reserve couldn't cover: would extend the tenor. */
  fxExtensionUsd: number;
  billedUsd: number;
  billedLocal: number;
  maintenanceTickets: number[];
}

export interface AgreementMonth {
  k: number;
  epochIndex: number;
  performance: MonthPerformance;
  flexSuspended: boolean;
  maintenanceTicket: boolean;
  /** Scheduled amortisation at the month's rate. */
  interestUsd: number;
  principalUsd: number;
  outstandingAfterUsd: number;
  due: DueResult;
  fx: FxPayment;
  aprAfter: number;
  installmentAfterUsd: number;
  ratchet?: { summary: string; changes: RatchetChange[] };
  /** Share of the outstanding principal earned this month, annualised (for realised yield). */
  annualisedReturn: number | null;
}

export interface Agreement {
  terms: AgreementTerms;
  state: AgreementState;
}

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** Present value of an annuity: the principal a given instalment repays. */
function principalFor(installment: number, apr: number, months: number): number {
  const r = apr / 12;
  return r === 0 ? installment * months : (installment * (1 - (1 + r) ** -months)) / r;
}

/** Terms for a site with no quote: the same most-affordable pricing its default economics used. */
export function termsFromSite(file: MarketsFile, site: SiteInfo, startEpoch: number, agreementId: string): AgreementTerms {
  const m = file.markets[site.market];
  const g = file.global;
  const el = expectedLoss(flatClimatology(m), g);
  const apr = aprBuildUp(m, g, el);
  const price = priceSystem(site, m, { apr: apr.apr, tenorMonths: m.maxTenorMonths, depositShare: g.maxDepositShare });
  const manual = site.economics.source === "manual";
  const installmentUsd = manual ? site.economics.paymentLocal / m.fxLocalPerUsd : price.installmentUsd;
  return {
    agreementId,
    siteId: site.siteId,
    customerName: site.customer.name,
    market: site.market,
    currency: m.currency,
    currencySymbol: m.currencySymbol,
    source: manual ? "manual" : "market-default",
    capexUsd: price.capexUsd,
    depositUsd: price.depositUsd,
    principalUsd: manual ? principalFor(installmentUsd, apr.apr, price.tenorMonths) : price.principalUsd,
    apr: apr.apr,
    tenorMonths: price.tenorMonths,
    installmentUsd,
    expectedLoss: el.total,
    fxPremium: apr.fxPremium,
    fxLocalPerUsdAtStart: m.fxLocalPerUsd,
    startEpoch,
    createdAt: new Date().toISOString(),
  };
}

export function termsFromQuote(site: SiteInfo, q: StoredQuote, startEpoch: number, agreementId: string): AgreementTerms {
  const { offer, apr } = q.quote;
  const p = offer.price;
  return {
    agreementId,
    siteId: site.siteId,
    quoteId: q.quoteId,
    customerName: site.customer.name,
    market: q.quote.market,
    currency: q.quote.currency,
    currencySymbol: q.quote.currencySymbol,
    source: "quote",
    capexUsd: p.capexUsd,
    depositUsd: p.depositUsd,
    principalUsd: p.principalUsd,
    apr: p.apr,
    tenorMonths: p.tenorMonths,
    installmentUsd: p.installmentUsd,
    expectedLoss: q.quote.expectedLoss.total,
    fxPremium: apr.fxPremium,
    fxLocalPerUsdAtStart: p.fxLocalPerUsd,
    startEpoch,
    createdAt: new Date().toISOString(),
  };
}

function initialState(t: AgreementTerms): AgreementState {
  return {
    status: "active",
    monthsClosed: 0,
    outstandingUsd: t.principalUsd,
    apr: t.apr,
    installmentUsd: t.installmentUsd,
    ratchet: NO_RATCHET,
    weatherBalanceUsd: 0,
    fxAnchorLocalPerUsd: t.fxLocalPerUsdAtStart,
    fxReserveUsd: 0,
    fxExtensionUsd: 0,
    billedUsd: 0,
    billedLocal: 0,
    maintenanceTickets: [],
  };
}

export interface AgreementDeps {
  db: Db;
  file: MarketsFile;
  sites: SiteStore;
  telemetry: TelemetryStore;
  weather: WeatherIndex;
  /** Market FX now (live /demo/fx overrides included). */
  fxNow: (m: Market) => number;
  /** Demo: ratchet reviews every 3 months instead of 12. */
  demo?: boolean;
}

export class AgreementBook {
  constructor(private readonly d: AgreementDeps) {}

  private nextId(siteId: string): string {
    return `AG-${siteId}`;
  }

  /** Open an agreement for a newly booked site (idempotent: one per site). */
  open(site: SiteInfo, quote?: StoredQuote, startEpoch?: number): Agreement {
    const existing = this.forSite(site.siteId);
    if (existing) return existing;
    // The keeper passes the on-chain loan's first month so both books bill the same months.
    const start = startEpoch ?? this.d.telemetry.currentEpoch() + 1;
    const id = this.nextId(site.siteId);
    const terms = quote ? termsFromQuote(site, quote, start, id) : termsFromSite(this.d.file, site, start, id);
    const state = initialState(terms);
    this.d.db
      .prepare("INSERT INTO agreements (agreement_id, site_id, created_at, terms, state) VALUES (?, ?, ?, ?, ?)")
      .run(id, site.siteId, terms.createdAt, JSON.stringify(terms), JSON.stringify(state));
    return { terms, state };
  }

  /** Every site gets an agreement: those booked before agreements existed start now. */
  openMissing(): void {
    for (const s of this.d.sites.list()) if (!this.forSite(s.siteId)) this.open(s);
  }

  removeForSite(siteId: string): void {
    const a = this.forSite(siteId);
    if (!a) return;
    tx(this.d.db, () => {
      this.d.db.prepare("DELETE FROM agreement_epochs WHERE agreement_id = ?").run(a.terms.agreementId);
      this.d.db.prepare("DELETE FROM agreements WHERE agreement_id = ?").run(a.terms.agreementId);
    });
  }

  private row(where: string, arg: string): Agreement | undefined {
    const r = this.d.db.prepare(`SELECT terms, state FROM agreements WHERE ${where} = ?`).get(arg) as
      | { terms: string; state: string }
      | undefined;
    return r ? { terms: JSON.parse(r.terms) as AgreementTerms, state: JSON.parse(r.state) as AgreementState } : undefined;
  }

  get(agreementId: string): Agreement | undefined {
    return this.row("agreement_id", agreementId);
  }

  forSite(siteId: string): Agreement | undefined {
    return this.row("site_id", siteId);
  }

  list(): Agreement[] {
    const rows = this.d.db.prepare("SELECT terms, state FROM agreements ORDER BY created_at").all() as Array<{ terms: string; state: string }>;
    return rows.map((r) => ({ terms: JSON.parse(r.terms) as AgreementTerms, state: JSON.parse(r.state) as AgreementState }));
  }

  months(agreementId: string, limit = 1000): AgreementMonth[] {
    const rows = this.d.db
      .prepare("SELECT body FROM agreement_epochs WHERE agreement_id = ? ORDER BY k DESC LIMIT ?")
      .all(agreementId, limit) as Array<{ body: string }>;
    return rows.map((r) => JSON.parse(r.body) as AgreementMonth).reverse();
  }

  /** Months an agreement may run past its tenor to make up cloudy-month relief. */
  maxExtensionMonths(): number {
    return this.d.file.global.weatherFlex.maxExtensionMonths;
  }

  /** Close every finished month of every agreement. Safe to call often. */
  catchUpAll(): void {
    for (const a of this.list()) this.catchUp(a);
  }

  /** Close the agreement's finished months, in order. */
  catchUp(a: Agreement): Agreement {
    const { terms } = a;
    const wf = this.d.file.global.weatherFlex;
    const lastMonth = terms.tenorMonths + wf.maxExtensionMonths;
    const finished = Math.min(lastMonth, this.d.telemetry.currentEpoch() - terms.startEpoch);
    let state = a.state;
    while (state.status === "active" && state.monthsClosed < finished) {
      const month = this.closeMonth(terms, state);
      state = month.state;
      tx(this.d.db, () => {
        this.d.db
          .prepare("INSERT OR REPLACE INTO agreement_epochs (agreement_id, k, body) VALUES (?, ?, ?)")
          .run(terms.agreementId, month.row.k, JSON.stringify(month.row));
        this.d.db.prepare("UPDATE agreements SET state = ? WHERE agreement_id = ?").run(JSON.stringify(state), terms.agreementId);
      });
    }
    return { terms, state };
  }

  private closeMonth(t: AgreementTerms, s: AgreementState): { row: AgreementMonth; state: AgreementState } {
    const { file, telemetry, weather } = this.d;
    const g = file.global;
    const k = s.monthsClosed + 1;
    const epochIndex = t.startEpoch + k - 1;
    const inTenor = k <= t.tenorMonths;
    const site = this.d.sites.get(t.siteId);
    const totals = telemetry.monthTotals(t.siteId, epochIndex);
    const perf = site
      ? monthPerformance(site, epochIndex, totals, telemetry, weather, file)
      : { epochIndex, W: 1, wSource: "site removed", sunIndex: null, coverage: 0, pr: null, scr: null, meterSilentDays: g.daysPerMonth };
    const flags = epochFlags({ epoch: k, pr: perf.pr, scr: perf.scr, W: perf.W, daysLate: 0, meterSilentDays: perf.meterSilentDays }, g.ratchet);

    // Scheduled amortisation at the current rate (the weather balance is separate).
    const r = s.apr / 12;
    const interest = inTenor ? r6(s.outstandingUsd * r) : 0;
    const principal = inTenor ? r6(Math.min(s.outstandingUsd, Math.max(0, s.installmentUsd - interest))) : 0;
    const outstanding = k === t.tenorMonths ? 0 : r6(s.outstandingUsd - principal);

    const due = dueForEpoch(
      {
        installmentUsd: s.installmentUsd,
        tenorMonths: t.tenorMonths,
        monthlyRate: r,
        epoch: k,
        weatherBalanceUsd: s.weatherBalanceUsd,
        W: Math.min(g.weatherFlex.wMax, Math.max(g.weatherFlex.wMin, perf.W)),
        flexSuspended: flags.flexSuspended,
      },
      g.weatherFlex,
    );

    // The FX premium inside the rate funds this loan's share of the FX reserve.
    const reserve = r6(s.fxReserveUsd + (inTenor ? s.outstandingUsd * (t.fxPremium / 12) : 0));
    const fx = fxLocalPayment({
      dueUsd: due.dueUsd,
      fxLocalPerUsd: this.d.fxNow(t.market),
      anchorLocalPerUsd: s.fxAnchorLocalPerUsd,
      fxReserveUsd: reserve,
      quarterlyRiseCap: g.fx.quarterlyRiseCap,
    });

    let apr = s.apr;
    let installment = s.installmentUsd;
    let ratchetState = s.ratchet;
    let ratchet: AgreementMonth["ratchet"];
    if (inTenor && k < t.tenorMonths && isReviewEpoch(k, g.ratchet, this.d.demo ?? true)) {
      const every = (this.d.demo ?? true) ? g.ratchet.reviewEveryEpochsDemo : g.ratchet.reviewEveryEpochsProduction;
      const window = [...this.months(t.agreementId, every - 1).map((m) => m.performance), perf].map((p, i) => ({
        epoch: k - every + 1 + i,
        pr: p.pr,
        scr: p.scr,
        W: p.W,
        daysLate: 0,
      }));
      const review = reviewRate(t.apr, s.ratchet, window, g.ratchet);
      ratchetState = review.state;
      ratchet = { summary: describeReview(review), changes: review.changes };
      if (review.aprAfter !== s.apr) {
        apr = review.aprAfter;
        installment = r6(annuityPayment(outstanding, apr, t.tenorMonths - k));
      }
    }

    const row: AgreementMonth = {
      k,
      epochIndex,
      performance: perf,
      flexSuspended: flags.flexSuspended,
      maintenanceTicket: inTenor && flags.maintenanceTicket,
      interestUsd: interest,
      principalUsd: principal,
      outstandingAfterUsd: outstanding,
      due,
      fx,
      aprAfter: apr,
      installmentAfterUsd: installment,
      ...(ratchet ? { ratchet } : {}),
      annualisedReturn: inTenor && s.outstandingUsd > 0 ? ((due.dueUsd - principal) / s.outstandingUsd) * 12 : null,
    };
    const state: AgreementState = {
      status: due.phase === "done" || k >= t.tenorMonths + g.weatherFlex.maxExtensionMonths ? "complete" : "active",
      monthsClosed: k,
      outstandingUsd: outstanding,
      apr,
      installmentUsd: installment,
      ratchet: ratchetState,
      weatherBalanceUsd: due.weatherBalanceAfterUsd,
      fxAnchorLocalPerUsd: nextFxAnchor(k, g.fx.epochsPerQuarter, s.fxAnchorLocalPerUsd, fx.chargedLocalPerUsd),
      fxReserveUsd: fx.fxReserveAfterUsd,
      fxExtensionUsd: r6(s.fxExtensionUsd + fx.extendUsd),
      billedUsd: r6(s.billedUsd + due.dueUsd),
      billedLocal: Math.round((s.billedLocal + fx.dueLocal) * 100) / 100,
      maintenanceTickets: row.maintenanceTicket ? [...s.maintenanceTickets, k] : s.maintenanceTickets,
    };
    return { row, state };
  }

  /** Full status for GET /agreements/:id: terms, state, this month so far, recent history. */
  status(agreementId: string): AgreementStatus | undefined {
    const found = this.get(agreementId);
    if (!found) return undefined;
    const a = this.catchUp(found);
    const { terms: t, state: s } = a;
    const { telemetry, weather, file } = this.d;
    const g = file.global;
    const k = s.monthsClosed + 1;
    const epochIndex = t.startEpoch + k - 1;
    const now = telemetry.currentEpoch();
    let current: AgreementStatus["current"] = null;
    if (s.status === "active") {
      if (epochIndex > now) {
        current = { k, epochIndex, phase: "not-started", startsInSec: Math.max(0, Math.round(epochIndex * telemetry.epochSeconds - nowSec(telemetry))) };
      } else {
        const site = this.d.sites.get(t.siteId);
        const elapsed = Math.max(1, nowSec(telemetry) - epochIndex * telemetry.epochSeconds);
        const perf = site ? monthPerformance(site, epochIndex, telemetry.monthTotals(t.siteId, epochIndex), telemetry, weather, file, elapsed) : null;
        const preview =
          perf &&
          dueForEpoch(
            {
              installmentUsd: s.installmentUsd,
              tenorMonths: t.tenorMonths,
              monthlyRate: s.apr / 12,
              epoch: k,
              weatherBalanceUsd: s.weatherBalanceUsd,
              W: Math.min(g.weatherFlex.wMax, Math.max(g.weatherFlex.wMin, perf.W)),
            },
            g.weatherFlex,
          );
        const fx = preview
          ? fxLocalPayment({
              dueUsd: preview.dueUsd,
              fxLocalPerUsd: this.d.fxNow(t.market),
              anchorLocalPerUsd: s.fxAnchorLocalPerUsd,
              fxReserveUsd: s.fxReserveUsd,
              quarterlyRiseCap: g.fx.quarterlyRiseCap,
            })
          : null;
        current = {
          k,
          epochIndex,
          phase: k <= t.tenorMonths ? "term" : "extension",
          endsInSec: Math.max(0, Math.round((epochIndex + 1) * telemetry.epochSeconds - nowSec(telemetry))),
          performance: perf,
          projectedDue: preview,
          projectedFx: fx,
        };
      }
    }
    return { agreement: t, state: s, current, history: this.months(agreementId, 12) };
  }

  /** Spec §4.10 / §8.1 GET /pool/report. */
  poolReport(): PoolReport {
    this.catchUpAll();
    const g = this.d.file.global;
    const all = this.list();
    const active = all.filter((a) => a.state.status === "active" && a.state.outstandingUsd > 0);
    const projected = projectedSeniorYield(
      active.map((a) => ({ principalUsd: a.state.outstandingUsd, apr: a.state.apr, expectedLoss: a.terms.expectedLoss, fxPremium: a.terms.fxPremium })),
      g,
    );

    // Realised: per billing month across the pool, cash earned ÷ principal outstanding, annualised,
    // net of the same fees and FX premium the projection takes off.
    const byEpoch = new Map<number, { earned: number; outstanding: number; fees: number }>();
    for (const a of all) {
      let outstandingStart = a.terms.principalUsd;
      for (const m of this.months(a.terms.agreementId)) {
        if (m.k <= a.terms.tenorMonths && outstandingStart > 0) {
          const e = byEpoch.get(m.epochIndex) ?? { earned: 0, outstanding: 0, fees: 0 };
          e.earned += m.due.dueUsd - m.principalUsd;
          e.outstanding += outstandingStart;
          e.fees += outstandingStart * (g.servicing + g.sereelFee + a.terms.fxPremium);
          byEpoch.set(m.epochIndex, e);
        }
        outstandingStart = m.outstandingAfterUsd;
      }
    }
    const series = [...byEpoch.entries()]
      .sort(([x], [y]) => x - y)
      .map(([, e]) => (e.outstanding > 0 ? ((e.earned * 12 - e.fees) / e.outstanding) * (1 - g.pool.liquidReserveShare) : 0));
    const realised = realisedYield(series, g);

    const sum = (f: (a: Agreement) => number) => r6(all.reduce((x, a) => x + f(a), 0));
    const installments = sum((a) => (a.state.status === "active" ? a.state.installmentUsd : 0));
    const weatherBalance = sum((a) => a.state.weatherBalanceUsd);
    return {
      asOf: new Date(nowSec(this.d.telemetry) * 1000).toISOString(),
      loans: { active: active.length, complete: all.filter((a) => a.state.status === "complete").length },
      principalOutstandingUsd: sum((a) => a.state.outstandingUsd),
      billedUsd: sum((a) => a.state.billedUsd),
      weatherBalanceUsd: weatherBalance,
      /** Weather balance as months of pool instalments: how far cloudy weather has pushed payments back. */
      weatherDragMonths: installments > 0 ? Math.round((weatherBalance / installments) * 100) / 100 : 0,
      fxReserveUsd: sum((a) => a.state.fxReserveUsd),
      fxExtensionUsd: sum((a) => a.state.fxExtensionUsd),
      maintenanceTickets: all.reduce((x, a) => x + a.state.maintenanceTickets.length, 0),
      sitesOnline: this.d.sites.list().filter((s) => this.d.telemetry.live(s.siteId)?.online).length,
      historyEpochs: series.length,
      yield: {
        label: realised.label,
        projected,
        realised,
      },
      arrears: { count: 0, note: "payments are collected on chain from step 3.7; until then every due is taken as paid" },
      tranches: { note: "senior/junior tranches are on chain from step 3.3" },
    };
  }
}

const nowSec = (telemetry: TelemetryStore) => telemetry.nowSec();

export interface AgreementStatus {
  agreement: AgreementTerms;
  state: AgreementState;
  current:
    | { k: number; epochIndex: number; phase: "not-started"; startsInSec: number }
    | {
        k: number;
        epochIndex: number;
        phase: "term" | "extension";
        endsInSec: number;
        performance: MonthPerformance | null;
        /** What this month's due would be at the weather so far. */
        projectedDue: DueResult | null;
        projectedFx: FxPayment | null;
      }
    | null;
  history: AgreementMonth[];
}

export interface PoolReport {
  asOf: string;
  loans: { active: number; complete: number };
  principalOutstandingUsd: number;
  billedUsd: number;
  weatherBalanceUsd: number;
  weatherDragMonths: number;
  fxReserveUsd: number;
  fxExtensionUsd: number;
  maintenanceTickets: number;
  sitesOnline: number;
  historyEpochs: number;
  yield: { label: "projected" | "realised"; projected: ProjectedYield; realised: RealisedYield };
  arrears: { count: number; note: string };
  tranches: { note: string };
}
