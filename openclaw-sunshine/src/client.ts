/**
 * Typed, keyless client for sunshine-api. The plugin holds no private keys: every
 * number comes from the API, and every chain action is signed server-side (spec §7B).
 */
import type { SunshinePluginConfig } from "./config.js";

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
  last?: { pW: number; cW: number; gW: number; bW?: number; soc?: number; receivedAt: number };
  appliances: Array<{ index: number; name: string; label: string; watts: number; on: boolean | null }>;
  today: { whProduced: number; whFromSolar: number; savedLocal: number };
  month: { sunIndex: number | null; savedLocal: number; paymentLocal: number; expectedSavingLocal: number; endsAt: number; startsAt: number };
  lastMonth: { sunIndex: number | null; savedLocal: number; paymentLocal: number; coverage: number } | null;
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
