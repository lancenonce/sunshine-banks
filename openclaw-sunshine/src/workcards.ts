/**
 * Work cards (spec §7B "visible work"): after a Sunshine Banks tool runs, a short card shows
 * what was done and what it was based on. One line by default; "Show math" expands the
 * labelled steps; "Why?" replays the reasoning (step 2.7).
 *
 * Built only from the tool's own result (numbers from the API), never from model text.
 */
import type { MyAgreement, PoolReport, QuoteResponse } from "./client.js";

export interface WorkCardLine {
  label: string;
  value: string;
}

export interface WorkCardDraft {
  tool: string;
  /** The one-line summary shown collapsed. */
  title: string;
  /** Labelled steps shown by "Show math". */
  math: WorkCardLine[];
  /** What the tool was asked (parameters, minus anything sensitive). */
  inputs: Record<string, unknown>;
  /** Ids this card is about, e.g. { quoteId } — /why can be asked by these too. */
  refs: Record<string, string>;
  /** Why it came out this way, in the engine's words (/why replays these). */
  reasons: string[];
  /** Where the inputs came from: satellite source and hash, formula version, rates. */
  sources: string[];
}

export interface WorkCard extends Omit<WorkCardDraft, "reasons" | "sources"> {
  cardId: string;
  createdAt: string;
  /** sha256 of the card's canonical JSON: what goes on chain in the DecisionLog (step 3.x). */
  hash: string;
  /** Cards stored before step 2.7 have none. */
  reasons?: string[];
  sources?: string[];
  /** The API re-hashed the stored card on read and it still matches. */
  verified?: boolean;
}

const money = (sym: string, n: number) => `${sym}${Math.round(n).toLocaleString("en-US")}`;
const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;

/** Parameters worth recording; drops anything that looks like a secret. */
function safeInputs(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params ?? {})) {
    if (/key|secret|seed|mnemonic|password|token/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

type Details = { ok?: boolean } & Record<string, unknown>;

function quoteCard(params: Record<string, unknown>, d: Details): WorkCardDraft | null {
  const r = d.result as QuoteResponse | undefined;
  if (!r?.quote) return null;
  const q = r.quote;
  const o = q.offer;
  const sym = q.currency === "NGN" ? "₦" : `${q.currency} `;
  const system = `${o.kwp} kWp${o.batteryKwh ? ` + ${o.batteryKwh} kWh` : ""}`;
  const title =
    q.status === "ok"
      ? `Quoted ${system} · ${money(sym, o.price.installmentLocal)}/mo · under your ${money(sym, o.affordability.capLocal)} cap`
      : `No affordable system found · closest ${system} at ${money(sym, o.price.installmentLocal)}/mo vs ${money(sym, o.affordability.capLocal)} cap`;
  return {
    tool: "sunshine_quote",
    title,
    math: [...q.math, { label: "Formula", value: `${q.formulaVersion}${q.memoryRef ? ` · memory ${q.memoryRef}` : ""}` }],
    inputs: safeInputs(params),
    refs: { quoteId: r.quoteId },
    reasons: [
      q.status === "ok"
        ? `Passes the affordability check: ${money(sym, o.price.installmentLocal)}/mo is within your ${money(sym, o.affordability.capLocal)} cap`
        : `Nothing fits within your ${money(sym, o.affordability.capLocal)} cap, even after the fallback steps`,
      ...(q.adjustments ?? []),
      ...(q.suggestBattery && !o.batteryKwh ? ["A battery is worth adding for evening use or outages"] : []),
    ],
    sources: [
      ...(r.climatology
        ? [`Sun at ${r.location?.city ?? (r.location ? `${r.location.lat.toFixed(2)}, ${r.location.lon.toFixed(2)}` : "your location")}: ${r.climatology.source}${r.climatology.sourceHash ? ` (data hash ${r.climatology.sourceHash.slice(0, 12)})` : ""}`]
        : []),
      `${q.apr ? `Rate ${pct(q.apr.apr, 2)} APR and price` : "Price"} from pricing engine ${q.formulaVersion}`,
      ...(q.fxLocalPerUsd ? [`FX ${Math.round(q.fxLocalPerUsd).toLocaleString("en-US")} ${q.currency}/USD`] : []),
      ...(q.memoryRef ? [`Your facts: memory ${q.memoryRef}`] : ["Your facts: as you told the bot in this chat"]),
    ],
  };
}

function agreementCard(d: Details): WorkCardDraft | null {
  const a = d.agreement as MyAgreement | undefined;
  if (!a?.agreement) return null;
  const t = a.agreement;
  const s = a.state;
  const sym = t.currencySymbol;
  const cur = a.current && "projectedDue" in a.current ? a.current : null;
  const rate = cur?.projectedFx?.chargedLocalPerUsd ?? t.fxLocalPerUsdAtStart;
  const local = (usd: number) => money(sym, usd * rate);
  const math: WorkCardLine[] = [
    { label: "Instalment (I)", value: `$${s.installmentUsd.toFixed(2)} ≈ ${local(s.installmentUsd)} at ${Math.round(rate)}/USD` },
    { label: "Rate", value: `${pct(s.apr, 2)}${s.apr !== t.apr ? ` (quoted ${pct(t.apr, 2)})` : ""}` },
  ];
  if (cur?.performance) {
    const p = cur.performance;
    math.push({ label: "Weather (W)", value: `${p.W.toFixed(2)} (${p.wSource})` });
    math.push({ label: "Meter", value: `PR ${p.pr ?? "–"} · self-use ${p.scr === null ? "–" : pct(p.scr, 0)} · reporting ${pct(p.coverage, 0)} of the month` });
  }
  if (cur?.projectedDue) math.push({ label: "Due rule", value: cur.projectedDue.rule });
  if (cur?.projectedFx) math.push({ label: "Due so far", value: `${money(sym, cur.projectedFx.dueLocal)}${cur.projectedFx.capped ? ` (${cur.projectedFx.rule})` : ""}` });
  math.push({ label: "Weather balance", value: `$${s.weatherBalanceUsd.toFixed(2)} ≈ ${local(s.weatherBalanceUsd)}` });
  const review = [...a.history].reverse().find((m) => m.ratchet);
  if (review?.ratchet) math.push({ label: `Rate review (month ${review.k})`, value: review.ratchet.summary });
  const due = cur?.projectedFx ? `${money(sym, cur.projectedFx.dueLocal)} due so far` : `${local(s.installmentUsd)}/mo`;
  const why = cur?.projectedDue ? ` · ${cur.projectedDue.rule.split(":")[0]}` : "";
  return {
    tool: "sunshine_agreement_status",
    title: `Loan ${t.agreementId} · month ${Math.min(s.monthsClosed + 1, t.tenorMonths)}/${t.tenorMonths} · ${due}${why}`,
    math,
    inputs: {},
    refs: { agreementId: t.agreementId },
    reasons: [
      ...(cur?.projectedDue ? [cur.projectedDue.rule] : []),
      ...(cur?.projectedFx?.capped ? [cur.projectedFx.rule] : []),
      ...(a.history.at(-1)?.flexSuspended ? ["Weather flex was paused last month: the meter was silent for over 7 days"] : []),
      ...(review?.ratchet ? [review.ratchet.summary] : []),
      "Payments follow the weather index, never your meter: low meter readings only ask the installer to check",
    ],
    sources: [
      ...(cur?.performance ? [`Weather index W ${cur.performance.W.toFixed(2)}: ${cur.performance.wSource}`] : []),
      `Loan terms fixed at signing: ${pct(t.apr, 2)} APR, ${t.tenorMonths} months, FX ${Math.round(t.fxLocalPerUsdAtStart)}/USD at start`,
    ],
  };
}

function poolCard(d: Details): WorkCardDraft | null {
  const r = d.report as PoolReport | undefined;
  if (!r?.yield) return null;
  const p = r.yield.projected;
  const realised = r.yield.label === "realised" && r.yield.realised.value !== null;
  return {
    tool: "sunshine_pool_report",
    title: realised
      ? `Senior yield ${pct(r.yield.realised.value!)} realised (${r.historyEpochs} months) · projected ${pct(p.projected)}`
      : `Senior yield ${pct(p.projected)} PROJECTED · ${r.loans.active} loans`,
    math: [
      { label: "Loans earn", value: `${pct(p.grossYield)} (Σ w × APR × (1 − EL))` },
      { label: "− servicing", value: pct(p.servicing) },
      { label: "− Sereel fee", value: pct(p.sereelFee) },
      { label: "− FX reserve", value: pct(p.fxReserveDrag) },
      { label: "− cash buffer", value: pct(p.liquidityDrag) },
      { label: "= senior yield", value: pct(p.projected) },
      { label: "Assumptions", value: p.assumptions.join("; ") },
      { label: "Weather drag", value: `$${Math.round(r.weatherBalanceUsd)} deferred (${r.weatherDragMonths} months of instalments)` },
    ],
    inputs: {},
    refs: {},
    reasons: realised
      ? [`Realised yield is measured from ${r.historyEpochs} closed months of repayments`]
      : [`Shown as projected until 3 months of repayments exist (${r.historyEpochs} so far)`],
    sources: p.assumptions,
  };
}

function switchCard(params: Record<string, unknown>, d: Details): WorkCardDraft | null {
  if (!d.appliance) return null;
  return {
    tool: "sunshine_set_appliance",
    title: `Switched ${String(d.appliance)} ${d.on ? "on" : "off"} remotely`,
    math: [
      { label: "Asked for", value: `${String(params.appliance)} → ${params.on ? "on" : "off"}` },
      { label: "Matched", value: String(d.appliance) },
      { label: "Delivered", value: "queued for the meter; applied on its next report (≈2 s)" },
    ],
    inputs: safeInputs(params),
    refs: {},
    reasons: ["You asked for it in this chat, and only the system linked to your chat can be switched"],
    sources: ["Your linked meter (the CoreS3 companion over USB)"],
  };
}

/** The card for a finished tool call, or null if this call doesn't get one (failures, reads with nothing to show). */
export function toWorkCard(toolName: string, params: Record<string, unknown>, details: unknown): WorkCardDraft | null {
  const d = (details ?? {}) as Details;
  if (d.ok === false) return null;
  switch (toolName) {
    case "sunshine_quote":
      return quoteCard(params, d);
    case "sunshine_agreement_status":
      return agreementCard(d);
    case "sunshine_pool_report":
      return poolCard(d);
    case "sunshine_set_appliance":
      return switchCard(params, d);
    default:
      return null;
  }
}

/** Collapsed card text. */
export function cardText(c: Pick<WorkCard, "title" | "cardId">): string {
  return `🧾 ${c.title}`;
}

/** Expanded card text ("Show math"). */
export function cardMathText(c: Pick<WorkCard, "title" | "math" | "cardId" | "hash">): string {
  const lines = c.math.map((l) => `• ${l.label}: ${l.value}`);
  return [`🧾 ${c.title}`, "", ...lines, "", `card ${c.cardId} · ${c.hash.slice(0, 12)}`].join("\n");
}

/** Plain-language replay of a card (/why, the Why? button, sunshine_why). */
export function whyText(c: WorkCard): string {
  const asked = Object.entries(c.inputs)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`);
  const integrity =
    c.verified === true
      ? `✓ Unchanged since ${c.createdAt.slice(0, 16).replace("T", " ")} UTC (hash ${c.hash.slice(0, 16)}… re-checked)`
      : c.verified === false
        ? `⚠ This record no longer matches its hash ${c.hash.slice(0, 16)}…: treat it as altered`
        : `Hash ${c.hash.slice(0, 16)}…`;
  return [
    `Why: ${c.title}`,
    ...(c.reasons?.length ? ["", "Decided because:", ...c.reasons.map((r) => `• ${r}`)] : []),
    "",
    "The numbers:",
    ...c.math.map((l) => `• ${l.label}: ${l.value}`),
    ...(c.sources?.length ? ["", "Based on:", ...c.sources.map((s) => `• ${s}`)] : []),
    ...(asked.length ? ["", "Asked with:", ...asked.map((a) => `• ${a}`)] : []),
    "",
    `Every number came from the Sunshine Banks engine, not the assistant. Card ${c.cardId}.`,
    integrity,
  ].join("\n");
}
