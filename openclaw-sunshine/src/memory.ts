/**
 * Editable memory, plugin side (steps 2.8–2.9). The API stores each user's memory file with
 * versions and hashes; this module maps quote inputs to memory facts and back, and renders
 * memory, diffs and history for chat.
 */
import type { QuoteRequest } from "./client.js";

export interface MemoryLoad {
  name: string;
  count?: number;
  watts?: number;
  hoursPerDay?: number;
  daytimeShare?: number;
}

export interface PricingFacts {
  market?: "RW" | "NG";
  city?: string;
  lat?: number;
  lon?: number;
  gridSpendLocalPerMonth?: number;
  generatorFuelLocalPerWeek?: number;
  outageHoursPerDay?: number;
  loads?: MemoryLoad[];
  wantsBattery?: boolean;
  requestedDepositUsd?: number;
}

export interface Preferences {
  name?: string;
  payday?: number;
  reminderTime?: string;
  language?: string;
  tone?: "friendly" | "brief" | "formal";
}

export interface MemoryChanges {
  facts?: Partial<PricingFacts>;
  prefs?: Partial<Preferences>;
}

export interface MemoryView {
  version: number;
  memoryRef: string | null;
  hash: string | null;
  updatedAt: string | null;
  markdown: string;
  body: { facts: PricingFacts; prefs: Preferences };
}

export interface FieldChange {
  section: "facts" | "prefs";
  key: string;
  label: string;
  from: string | null;
  to: string | null;
}

export type MemoryProposal =
  | { status: "unchanged"; fromVersion: number; changes: FieldChange[]; diff: string[] }
  | { status: "applied"; fromVersion: number; toVersion: number; pricingChanged: boolean; changes: FieldChange[]; diff: string[]; view: MemoryView }
  | { status: "pending"; pendingId: string; fromVersion: number; pricingChanged: boolean; changes: FieldChange[]; diff: string[] };

export interface MemoryHistory {
  versions: Array<{ version: number; memoryRef: string; createdAt: string; reason: string; changes: FieldChange[] }>;
}

/** The pricing facts in a quote request (everything the user told the bot). */
export function factsFromQuote(q: Omit<QuoteRequest, "memoryRef">): PricingFacts {
  const f: PricingFacts = { market: q.market, gridSpendLocalPerMonth: q.gridSpendLocalPerMonth, loads: q.loads, wantsBattery: q.wantsBattery };
  if (q.city !== undefined) f.city = q.city;
  if (q.lat !== undefined) f.lat = q.lat;
  if (q.lon !== undefined) f.lon = q.lon;
  if (q.generatorFuelLocalPerWeek !== undefined) f.generatorFuelLocalPerWeek = q.generatorFuelLocalPerWeek;
  if (q.outageHoursPerDay !== undefined) f.outageHoursPerDay = q.outageHoursPerDay;
  if (q.requestedDepositUsd !== undefined) f.requestedDepositUsd = q.requestedDepositUsd;
  return f;
}

/** A quote request from memory, or null if memory doesn't hold enough to price yet. */
export function quoteFromFacts(f: PricingFacts, memoryRef: string | null): QuoteRequest | null {
  if (!f.market || f.gridSpendLocalPerMonth === undefined || !f.loads?.length || f.wantsBattery === undefined) return null;
  return {
    market: f.market,
    gridSpendLocalPerMonth: f.gridSpendLocalPerMonth,
    loads: f.loads,
    wantsBattery: f.wantsBattery,
    ...(f.city !== undefined && { city: f.city }),
    ...(f.lat !== undefined && { lat: f.lat }),
    ...(f.lon !== undefined && { lon: f.lon }),
    ...(f.generatorFuelLocalPerWeek !== undefined && { generatorFuelLocalPerWeek: f.generatorFuelLocalPerWeek }),
    ...(f.outageHoursPerDay !== undefined && { outageHoursPerDay: f.outageHoursPerDay }),
    ...(f.requestedDepositUsd !== undefined && { requestedDepositUsd: f.requestedDepositUsd }),
    ...(memoryRef && { memoryRef }),
  };
}

/** The memory file for chat. */
export function memoryText(v: MemoryView): string {
  if (v.version === 0) return "Your Sunshine Banks memory is empty. Facts you give me for a quote are saved here, and you can change or delete them any time.";
  return [
    `🧠 Your Sunshine Banks memory · v${v.version}`,
    "",
    v.markdown.replace(/^# .*\n\n?/, "").replace(/^## /gm, "").trim(),
    "",
    `Version ${v.memoryRef} · updated ${v.updatedAt?.slice(0, 16).replace("T", " ")} UTC`,
    "To change something, just tell me (\"my generator is 40k a week now\").",
  ].join("\n");
}

export function diffText(diff: string[]): string {
  return diff.join("\n");
}

/** The pending-change card. */
export function proposalText(p: Extract<MemoryProposal, { status: "pending" }>): string {
  return [`🧠 Change to your memory (v${p.fromVersion} → v${p.fromVersion + 1}), not saved yet:`, "", diffText(p.diff), "", "Confirm to save it and get a fresh quote."].join("\n");
}

export function historyText(h: MemoryHistory): string {
  if (!h.versions.length) return "No memory versions yet.";
  return [
    "🕘 Memory history (newest first)",
    "",
    ...h.versions.map((v) => {
      const what = v.changes.length ? v.changes.map((c) => `${c.label}: ${c.from ?? "–"} → ${c.to ?? "–"}`).join("; ") : "no field changes";
      return `v${v.version} · ${v.createdAt.slice(0, 16).replace("T", " ")} · ${v.reason}\n   ${what}`;
    }),
  ].join("\n");
}

/** Short codes for the Edit buttons (Telegram callback_data is ≤ 64 bytes). */
export const EDITABLE: Record<string, { label: string; ask: string }> = {
  grid: { label: "Grid spend", ask: "I want to update how much I spend on grid electricity" },
  gen: { label: "Generator", ask: "I want to update my generator fuel spend" },
  out: { label: "Outages", ask: "I want to update how many hours of outages I get" },
  apps: { label: "Appliances", ask: "I want to update my appliances" },
  bat: { label: "Battery", ask: "I want to change whether I want a battery" },
  pay: { label: "Payday", ask: "I want to set my payday" },
  rem: { label: "Reminder time", ask: "I want to set the time for my reminders" },
};
