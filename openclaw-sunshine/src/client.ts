/**
 * Typed, keyless client for sunshine-api. The plugin holds no private keys: every
 * number comes from the API, and every chain action is signed server-side (spec §7B).
 */
import type { SunshinePluginConfig } from "./config.js";
import type { MemoryChanges, MemoryHistory, MemoryProposal, MemoryView, PricingFacts } from "./memory.js";
import type { WorkCard, WorkCardDraft } from "./workcards.js";

export class SunshineApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Machine-readable code from the API, e.g. "not_linked", "device_offline". */
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Live view of the requester's own system (GET /me/system). */
export interface MySystem {
  site: { siteId: string; customer: { name: string }; city: string; kwp: number; batteryKwh: number; economics: { currencySymbol: string; paymentLocal: number } };
  online: boolean;
  /** "missing": no solar panel on the meter, so solar isn't being measured. */
  panel?: "connected" | "missing" | null;
  last?: { pW: number; cW: number; gW: number; bW?: number; soc?: number; receivedAt: number };
  appliances: Array<{ index: number; name: string; label: string; watts: number; on: boolean | null }>;
  today: { whProduced: number; whFromSolar: number; savedLocal: number };
  month: { sunIndex: number | null; savedLocal: number; paymentLocal: number; expectedSavingLocal: number; endsAt: number; startsAt: number };
  lastMonth: { sunIndex: number | null; savedLocal: number; paymentLocal: number; coverage: number } | null;
  performance?: Performance;
}

/** This month's weather, performance and self-use (on /me/system). */
export interface Performance {
  W: number;
  wSource: string;
  sunIndex: number | null;
  coverage: number;
  pr: number | null;
  scr: number | null;
}

interface DueView {
  dueUsd: number;
  weatherBalanceAfterUsd: number;
  rule: string;
}
interface FxView {
  dueLocal: number;
  chargedLocalPerUsd: number;
  capped: boolean;
  rule: string;
}

/** The requester's own place in the vault, read from the chain (GET /me/pool-position). */
export interface PoolPosition {
  pool: { navUsd: number; cashUsd: number; lentUsd: number };
  positions: Array<{ address: string; admitted: boolean; shares: number; valueUsd: number; allowanceLeftUsd: number }>;
}

/** The requester's own loan (GET /me/agreement). */
export interface OnChainLoan {
  loanId: number;
  status: string;
  payBox: string;
  depositUsd: number;
  depositPaidUsd: number;
  owedUsd: number;
  overdueUsd: number;
  paidAheadUsd: number;
  paidTotalUsd: number;
}

export interface MyAgreement {
  /** The on-chain loan for this chat, when there is one (step 3.7). */
  onChain?: OnChainLoan;
  /** The team's decision on the latest accepted quote. */
  review?: { quoteId: string; status: "pending" | "approved" | "rejected" | string };
  agreement: {
    agreementId: string;
    customerName: string;
    currencySymbol: string;
    principalUsd: number;
    apr: number;
    tenorMonths: number;
    installmentUsd: number;
    fxLocalPerUsdAtStart: number;
  };
  state: {
    status: "active" | "complete";
    monthsClosed: number;
    outstandingUsd: number;
    apr: number;
    installmentUsd: number;
    weatherBalanceUsd: number;
    maintenanceTickets: number[];
  };
  current:
    | null
    | { k: number; phase: "not-started"; startsInSec: number }
    | { k: number; phase: "term" | "extension"; endsInSec: number; performance: Performance | null; projectedDue: DueView | null; projectedFx: FxView | null };
  history: Array<{
    k: number;
    performance: Performance;
    flexSuspended: boolean;
    maintenanceTicket: boolean;
    due: DueView;
    fx: FxView;
    ratchet?: { summary: string };
  }>;
}

export interface PoolReport {
  loans: { active: number; complete: number };
  principalOutstandingUsd: number;
  weatherBalanceUsd: number;
  weatherDragMonths: number;
  fxReserveUsd: number;
  maintenanceTickets: number;
  sitesOnline: number;
  historyEpochs: number;
  yield: {
    label: "projected" | "realised";
    projected: { projected: number; grossYield: number; servicing: number; sereelFee: number; fxReserveDrag: number; liquidityDrag: number; assumptions: string[] };
    realised: { value: number | null; epochs: number };
  };
  arrears: { count: number; note: string };
  tranches: { note: string };
}

export interface Approval {
  approvalId: string;
  quoteId: string;
  status: "pending" | "approved" | "rejected";
  summary: string;
  reasons: string[];
  decidedBy?: string;
  adminNotified: boolean;
}

export interface SwitchResult {
  queued: true;
  appliance: string;
  alreadyInState: boolean;
  message: string;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface QuoteRequest {
  market: "RW" | "NG";
  city?: string;
  lat?: number;
  lon?: number;
  gridSpendLocalPerMonth: number;
  generatorFuelLocalPerWeek?: number;
  outageHoursPerDay?: number;
  loads: Array<{ name: string; count?: number; watts?: number; hoursPerDay?: number; daytimeShare?: number }>;
  wantsBattery: boolean;
  requestedDepositUsd?: number;
  memoryRef?: string;
}

/** The parts of the API's quote response the plugin relies on. */
export interface QuoteResponse {
  quoteId: string;
  createdAt: string;
  location: { lat: number; lon: number; city?: string };
  climatology: { source: string; sourceHash?: string };
  quote: {
    status: "ok" | "unaffordable";
    formulaVersion: string;
    currency: string;
    fxLocalPerUsd: number;
    memoryRef?: string;
    summaryText: string;
    adjustments: string[];
    suggestBattery: boolean;
    math: Array<{ label: string; value: string }>;
    apr: { apr: number };
    offer: {
      stage: string;
      kwp: number;
      batteryKwh: number;
      tenorMonths: number;
      depositShare: number;
      price: { capexUsd: number; depositUsd: number; principalUsd: number; installmentUsd: number; installmentLocal: number };
      affordability: { capLocal: number; cDisplaced: number; passes: boolean };
    };
  };
}

export class SunshineClient {
  constructor(
    private readonly cfg: SunshinePluginConfig,
    private readonly fetchImpl: FetchLike = (u, i) => fetch(u, i),
  ) {}

  quote(req: QuoteRequest, signal?: AbortSignal): Promise<QuoteResponse> {
    return this.request<QuoteResponse>("POST", "/quote", req, signal);
  }

  // Remote control. `requester` is "<channel>:<senderId>" from the host's tool context,
  // never from the model; the API acts only on the site linked to it.
  link(requester: string, code: string, signal?: AbortSignal) {
    return this.request<{ linked: true; site: { siteId: string; customer: { name: string }; city: string } }>(
      "POST",
      "/me/link",
      { code },
      signal,
      requester,
    );
  }

  mySystem(requester: string, signal?: AbortSignal) {
    return this.request<MySystem>("GET", "/me/system", undefined, signal, requester);
  }

  setAppliance(requester: string, appliance: string, on: boolean, signal?: AbortSignal) {
    return this.request<SwitchResult>("POST", "/me/appliances", { appliance, on }, signal, requester);
  }

  myAgreement(requester: string, signal?: AbortSignal) {
    return this.request<MyAgreement>("GET", "/me/agreement", undefined, signal, requester);
  }

  myPoolPosition(requester: string, signal?: AbortSignal) {
    return this.request<PoolPosition>("GET", "/me/pool-position", undefined, signal, requester);
  }

  poolReport(signal?: AbortSignal) {
    return this.request<PoolReport>("GET", "/pool/report", undefined, signal);
  }

  // Work cards: stored by the API (hashed), scoped to the requester that caused them.
  saveWorkCard(card: WorkCardDraft, requester?: string, signal?: AbortSignal) {
    return this.request<WorkCard>("POST", "/workcards", card, signal, requester);
  }

  workCard(idOrRef: string, requester?: string, signal?: AbortSignal) {
    return this.request<WorkCard>("GET", `/workcards/${encodeURIComponent(idOrRef)}`, undefined, signal, requester);
  }

  recentWorkCards(requester?: string, signal?: AbortSignal) {
    return this.request<{ cards: WorkCard[] }>("GET", "/workcards", undefined, signal, requester);
  }

  // Editable memory: per chat user, versioned. Pricing changes wait for the user's confirm tap.
  memory(requester: string, signal?: AbortSignal) {
    return this.request<MemoryView>("GET", "/me/memory", undefined, signal, requester);
  }

  memoryHistory(requester: string, signal?: AbortSignal) {
    return this.request<MemoryHistory>("GET", "/me/memory/history", undefined, signal, requester);
  }

  recordMemory(requester: string, facts: PricingFacts, signal?: AbortSignal) {
    return this.request<MemoryView>("POST", "/me/memory/record", { facts }, signal, requester);
  }

  proposeMemory(requester: string, changes: MemoryChanges, signal?: AbortSignal) {
    return this.request<MemoryProposal>("POST", "/me/memory/propose", changes, signal, requester);
  }

  confirmMemory(requester: string, pendingId: string, signal?: AbortSignal) {
    return this.request<Extract<MemoryProposal, { status: "applied" }>>("POST", "/me/memory/confirm", { pendingId }, signal, requester);
  }

  cancelMemory(requester: string, pendingId: string, signal?: AbortSignal) {
    return this.request<{ status: "cancelled" }>("POST", "/me/memory/cancel", { pendingId }, signal, requester);
  }

  forgetMe(requester: string, signal?: AbortSignal) {
    return this.request<{ forgotten: true; versions: number; cards: number }>("DELETE", "/me/memory", undefined, signal, requester);
  }

  // Approvals: the borrower accepts their own quote; only the admin group's tap decides.
  acceptQuote(requester: string, quoteId: string, signal?: AbortSignal) {
    return this.request<Approval>("POST", `/me/quotes/${encodeURIComponent(quoteId)}/accept`, undefined, signal, requester);
  }

  decideApproval(approvalId: string, decision: "approve" | "reject", tap: { chatId: string; senderId: string }, signal?: AbortSignal) {
    return this.request<Approval>("POST", `/approvals/${encodeURIComponent(approvalId)}/decide`, { decision, ...tap }, signal);
  }

  // Write actions (optional tools). The API answers 501 until the chain lands (step 3.6).
  createAgreement(requester: string, body: { quoteId?: string; borrowerAddress: string }, signal?: AbortSignal) {
    return this.request<{ message: string }>("POST", "/agreements", body, signal, requester);
  }

  proposeApproval(requester: string | undefined, agreementId: string, reasoning: string, signal?: AbortSignal) {
    return this.request<{ message: string }>("POST", `/agreements/${encodeURIComponent(agreementId)}/propose-approval`, { reasoning }, signal, requester);
  }

  admitInvestor(requester: string, body: { address: string; amountUsd: number }, signal?: AbortSignal) {
    return this.request<{ message: string }>("POST", "/pool/admit", body, signal, requester);
  }

  requestWithdrawal(requester: string, body: { address: string; amountUsd: number }, signal?: AbortSignal) {
    return this.request<{ message: string }>("POST", "/pool/withdraw-request", body, signal, requester);
  }

  async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, requester?: string): Promise<T> {
    const timeout = AbortSignal.timeout(this.cfg.timeoutMs ?? 15_000);
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.cfg.apiToken) headers.authorization = `Bearer ${this.cfg.apiToken}`;
    if (requester) headers["x-sunshine-requester"] = requester;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.cfg.apiBaseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      throw new SunshineApiError(`Sunshine Banks service unreachable (${(e as Error).message})`, 0);
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      throw new SunshineApiError(`Sunshine Banks service returned invalid JSON (HTTP ${res.status})`, res.status);
    }
    if (!res.ok) {
      const err = json as { error?: string; message?: string } | undefined;
      // /me routes put a user-facing sentence in `message` and a code in `error`.
      throw new SunshineApiError(err?.message ?? err?.error ?? `HTTP ${res.status}`, res.status, err?.error);
    }
    return json as T;
  }
}
