import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { tx, type Db } from "./db.js";
import { parseRequester, requesterKey } from "./remote.js";

/**
 * Editable memory (spec §7.4, steps 2.8–2.9). Each chat user has one small memory file in
 * markdown: the pricing facts they gave the bot and their preferences. Every change is a new
 * version with a sha256 of its markdown; quotes record which version they used (memoryRef).
 *
 * Changing a pricing fact never happens silently: it becomes a pending change with a diff,
 * applied only when the user confirms (a button tap). Preferences apply at once. The user
 * can see every version and can delete everything ("forget me").
 */

export interface Load {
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
  loads?: Load[];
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

export interface MemoryBody {
  facts: PricingFacts;
  prefs: Preferences;
}

/** A requested change: a value sets the field, null clears it, absent leaves it. */
export interface MemoryChanges {
  facts?: { [K in keyof PricingFacts]?: PricingFacts[K] | null };
  prefs?: { [K in keyof Preferences]?: Preferences[K] | null };
}

export interface FieldChange {
  section: "facts" | "prefs";
  key: string;
  label: string;
  from: string | null;
  to: string | null;
}

export interface MemoryView {
  version: number;
  memoryRef: string | null;
  hash: string | null;
  updatedAt: string | null;
  markdown: string;
  body: MemoryBody;
}

// ---------- rendering ----------

const SYMBOL: Record<string, string> = { NG: "₦", RW: "RWF " };
const MARKET_NAME: Record<string, string> = { NG: "Nigeria", RW: "Rwanda" };
const money = (b: MemoryBody, n: number) => `${SYMBOL[b.facts.market ?? ""] ?? ""}${Math.round(n).toLocaleString("en-US")}`;

function loadsText(loads: Load[]): string {
  return loads
    .map((l) => {
      const extras = [l.watts !== undefined && `${l.watts} W`, l.hoursPerDay !== undefined && `${l.hoursPerDay} h/day`].filter(Boolean).join(", ");
      return `${l.count && l.count > 1 ? `${l.count}× ` : ""}${l.name}${extras ? ` (${extras})` : ""}`;
    })
    .join(", ");
}

interface Field {
  section: "facts" | "prefs";
  key: string;
  label: string;
  fmt: (v: never, b: MemoryBody) => string;
}

/** Display order and wording. Every fact the bot uses for pricing has a line here. */
const FIELDS: Field[] = [
  { section: "facts", key: "market", label: "Market", fmt: (v: string) => MARKET_NAME[v] ?? v },
  { section: "facts", key: "city", label: "Location", fmt: (v: string) => v },
  { section: "facts", key: "lat", label: "Latitude", fmt: (v: number) => v.toFixed(3) },
  { section: "facts", key: "lon", label: "Longitude", fmt: (v: number) => v.toFixed(3) },
  { section: "facts", key: "gridSpendLocalPerMonth", label: "Grid spend", fmt: (v: number, b) => `${money(b, v)} / month` },
  { section: "facts", key: "generatorFuelLocalPerWeek", label: "Generator fuel", fmt: (v: number, b) => `${money(b, v)} / week` },
  { section: "facts", key: "outageHoursPerDay", label: "Outages", fmt: (v: number) => `${v} h / day` },
  { section: "facts", key: "loads", label: "Appliances", fmt: (v: Load[]) => loadsText(v) },
  { section: "facts", key: "wantsBattery", label: "Battery", fmt: (v: boolean) => (v ? "wanted" : "not wanted") },
  { section: "facts", key: "requestedDepositUsd", label: "Deposit offered", fmt: (v: number) => `$${Math.round(v).toLocaleString("en-US")}` },
  { section: "prefs", key: "name", label: "Name", fmt: (v: string) => v },
  { section: "prefs", key: "payday", label: "Payday", fmt: (v: number) => `day ${v} of the month` },
  { section: "prefs", key: "reminderTime", label: "Reminders at", fmt: (v: string) => v },
  { section: "prefs", key: "language", label: "Language", fmt: (v: string) => v },
  { section: "prefs", key: "tone", label: "Tone", fmt: (v: string) => v },
];

const valueOf = (b: MemoryBody, f: Field): unknown => (b[f.section] as Record<string, unknown>)[f.key];

function line(b: MemoryBody, f: Field): string | null {
  const v = valueOf(b, f);
  if (v === undefined || v === null) return null;
  const tag = f.section === "facts" ? " (self-reported)" : "";
  return `- ${f.label}: ${f.fmt(v as never, b)}${f.section === "facts" && f.key !== "market" && f.key !== "lat" && f.key !== "lon" ? tag : ""}`;
}

/** The memory file. Deterministic: the same body always renders (and hashes) the same. */
export function renderMemory(b: MemoryBody): string {
  const section = (s: "facts" | "prefs") => {
    const lines = FIELDS.filter((f) => f.section === s)
      .map((f) => line(b, f))
      .filter((l): l is string => l !== null);
    return lines.length ? lines : ["- (nothing yet)"];
  };
  return ["# Sunshine Banks memory", "", "## Pricing facts", ...section("facts"), "", "## Preferences", ...section("prefs"), ""].join("\n");
}

// ---------- diffing ----------

export type DiffOp = { op: " " | "-" | "+"; line: string };

/** Line diff (longest common subsequence). */
export function lineDiff(a: string[], b: string[]): DiffOp[] {
  const n = a.length,
    m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const out: DiffOp[] = [];
  let i = 0,
    j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) out.push({ op: " ", line: a[i++]! }), j++;
    else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ op: "-", line: a[i++]! });
    else out.push({ op: "+", line: b[j++]! });
  }
  while (i < n) out.push({ op: "-", line: a[i++]! });
  while (j < m) out.push({ op: "+", line: b[j++]! });
  return out;
}

/** Only the changed lines, "- old" / "+ new", for chat. */
export function changedLines(before: MemoryBody, after: MemoryBody): string[] {
  return lineDiff(renderMemory(before).split("\n"), renderMemory(after).split("\n"))
    .filter((d) => d.op !== " ")
    .map((d) => `${d.op} ${d.line.replace(/^- /, "")}`);
}

const same = (x: unknown, y: unknown) => JSON.stringify(x ?? null) === JSON.stringify(y ?? null);

/** Field-level changes, in display order. */
export function fieldChanges(before: MemoryBody, after: MemoryBody): FieldChange[] {
  return FIELDS.filter((f) => !same(valueOf(before, f), valueOf(after, f))).map((f) => {
    const fmt = (b: MemoryBody) => {
      const v = valueOf(b, f);
      return v === undefined || v === null ? null : f.fmt(v as never, b);
    };
    return { section: f.section, key: f.key, label: f.label, from: fmt(before), to: fmt(after) };
  });
}

/** Applies changes: values set, null clears, absent keeps. Returns a new body. */
export function applyChanges(b: MemoryBody, c: MemoryChanges): MemoryBody {
  const merge = <T extends object>(base: T, ch: Record<string, unknown> | undefined): T => {
    const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
    for (const [k, v] of Object.entries(ch ?? {})) {
      if (v === undefined) continue;
      if (v === null) delete out[k];
      else out[k] = v;
    }
    return out as T;
  };
  return { facts: merge(b.facts, c.facts), prefs: merge(b.prefs, c.prefs) };
}

export const EMPTY_MEMORY: MemoryBody = { facts: {}, prefs: {} };

// ---------- store ----------

const PENDING_TTL_MS = 30 * 60_000;

export class MemoryError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface VersionRow {
  version: number;
  created_at: string;
  hash: string;
  body: string;
  reason: string;
  changes: string;
}

export class MemoryStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  private latest(requester: string): VersionRow | undefined {
    return this.db.prepare("SELECT * FROM memory_versions WHERE requester = ? ORDER BY version DESC LIMIT 1").get(requester) as VersionRow | undefined;
  }

  current(requester: string): MemoryView {
    const row = this.latest(requester);
    const body = row ? (JSON.parse(row.body) as MemoryBody) : EMPTY_MEMORY;
    return {
      version: row?.version ?? 0,
      memoryRef: row ? `v${row.version}-${row.hash.slice(0, 8)}` : null,
      hash: row?.hash ?? null,
      updatedAt: row?.created_at ?? null,
      markdown: renderMemory(body),
      body,
    };
  }

  history(requester: string, limit = 20) {
    const rows = this.db.prepare("SELECT * FROM memory_versions WHERE requester = ? ORDER BY version DESC LIMIT ?").all(requester, limit) as unknown as VersionRow[];
    return rows.map((r) => ({
      version: r.version,
      memoryRef: `v${r.version}-${r.hash.slice(0, 8)}`,
      createdAt: r.created_at,
      reason: r.reason,
      changes: JSON.parse(r.changes) as FieldChange[],
    }));
  }

  private write(requester: string, before: MemoryView, after: MemoryBody, reason: string): MemoryView {
    const markdown = renderMemory(after);
    const hash = createHash("sha256").update(markdown).digest("hex");
    const version = before.version + 1;
    this.db
      .prepare("INSERT INTO memory_versions (requester, version, created_at, hash, body, reason, changes) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(requester, version, new Date(this.now()).toISOString(), hash, JSON.stringify(after), reason, JSON.stringify(fieldChanges(before.body, after)));
    return this.current(requester);
  }

  /** Facts the user just gave in the quote intake: saved as a new version if anything changed. */
  record(requester: string, facts: PricingFacts): MemoryView {
    return tx(this.db, () => {
      const cur = this.current(requester);
      const after = applyChanges(cur.body, { facts });
      return same(cur.body, after) ? cur : this.write(requester, cur, after, "quote intake");
    });
  }

  /** Preferences apply now; any pricing fact makes the whole change pending until confirmed. */
  propose(requester: string, changes: MemoryChanges) {
    return tx(this.db, () => {
      const cur = this.current(requester);
      const after = applyChanges(cur.body, changes);
      const fields = fieldChanges(cur.body, after);
      const diff = changedLines(cur.body, after);
      if (!fields.length) return { status: "unchanged" as const, fromVersion: cur.version, changes: fields, diff, view: cur };
      const pricingChanged = fields.some((f) => f.section === "facts");
      if (!pricingChanged) {
        const view = this.write(requester, cur, after, "preference update");
        return { status: "applied" as const, fromVersion: cur.version, toVersion: view.version, pricingChanged, changes: fields, diff, view };
      }
      const pendingId = `MP-${this.now().toString(36)}-${randomBytes(2).toString("hex")}`;
      this.db
        .prepare("INSERT INTO memory_pending (pending_id, requester, base_version, created_at, changes) VALUES (?, ?, ?, ?, ?)")
        .run(pendingId, requester, cur.version, this.now(), JSON.stringify(changes));
      return { status: "pending" as const, pendingId, fromVersion: cur.version, pricingChanged, changes: fields, diff };
    });
  }

  private pending(requester: string, pendingId: string) {
    const row = this.db.prepare("SELECT * FROM memory_pending WHERE pending_id = ? AND requester = ?").get(pendingId, requester) as
      | { base_version: number; created_at: number; changes: string }
      | undefined;
    if (!row) throw new MemoryError(404, "no_pending", "That change isn't waiting any more (already confirmed, cancelled, or not yours).");
    if (this.now() - row.created_at > PENDING_TTL_MS) {
      this.db.prepare("DELETE FROM memory_pending WHERE pending_id = ?").run(pendingId);
      throw new MemoryError(410, "expired", "That change expired. Tell me again and I'll show the new diff.");
    }
    return row;
  }

  confirm(requester: string, pendingId: string) {
    return tx(this.db, () => {
      const p = this.pending(requester, pendingId);
      const cur = this.current(requester);
      this.db.prepare("DELETE FROM memory_pending WHERE pending_id = ?").run(pendingId);
      // Never apply a diff the user didn't see: if memory moved on, ask again.
      if (cur.version !== p.base_version) throw new MemoryError(409, "stale", "Your memory changed since this diff was shown. Tell me again and I'll show the new diff.");
      const after = applyChanges(cur.body, JSON.parse(p.changes) as MemoryChanges);
      const fields = fieldChanges(cur.body, after);
      const diff = changedLines(cur.body, after);
      const view = this.write(requester, cur, after, "confirmed change");
      return { status: "applied" as const, fromVersion: cur.version, toVersion: view.version, pricingChanged: fields.some((f) => f.section === "facts"), changes: fields, diff, view };
    });
  }

  cancel(requester: string, pendingId: string) {
    this.pending(requester, pendingId);
    this.db.prepare("DELETE FROM memory_pending WHERE pending_id = ?").run(pendingId);
    return { status: "cancelled" as const };
  }

  /** "Forget me": every memory version, pending change and work card for this chat. */
  forget(requester: string) {
    return tx(this.db, () => {
      const versions = Number(this.db.prepare("DELETE FROM memory_versions WHERE requester = ?").run(requester).changes);
      this.db.prepare("DELETE FROM memory_pending WHERE requester = ?").run(requester);
      this.db.prepare("DELETE FROM work_card_refs WHERE card_id IN (SELECT card_id FROM work_cards WHERE requester = ?)").run(requester);
      const cards = Number(this.db.prepare("DELETE FROM work_cards WHERE requester = ?").run(requester).changes);
      return { forgotten: true as const, versions, cards };
    });
  }
}

// ---------- routes ----------

const nullable = (s: Record<string, unknown>) => ({ ...s, type: [s.type as string, "null"] });
const num = (min: number, max: number) => ({ type: "number", minimum: min, maximum: max });
const loadSchema = {
  type: "array",
  minItems: 1,
  maxItems: 40,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: {
      name: { type: "string", minLength: 1, maxLength: 40 },
      count: { type: "integer", minimum: 1, maximum: 50 },
      watts: num(0, 20_000),
      hoursPerDay: num(0, 24),
      daytimeShare: num(0, 1),
    },
  },
};
const factProps = {
  market: { type: "string", enum: ["RW", "NG"] },
  city: { type: "string", minLength: 1, maxLength: 80 },
  lat: num(-90, 90),
  lon: num(-180, 180),
  gridSpendLocalPerMonth: num(0, 1e9),
  generatorFuelLocalPerWeek: num(0, 1e9),
  outageHoursPerDay: num(0, 24),
  loads: loadSchema,
  wantsBattery: { type: "boolean" },
  requestedDepositUsd: num(0, 1e7),
};
const prefProps = {
  name: { type: "string", minLength: 1, maxLength: 40 },
  payday: { type: "integer", minimum: 1, maximum: 31 },
  reminderTime: { type: "string", pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" },
  language: { type: "string", minLength: 2, maxLength: 20 },
  tone: { type: "string", enum: ["friendly", "brief", "formal"] },
};
const allNullable = (props: Record<string, Record<string, unknown>>) =>
  Object.fromEntries(Object.entries(props).map(([k, v]) => [k, v.enum ? { ...v, enum: [...(v.enum as unknown[]), null], type: [v.type as string, "null"] } : nullable(v)]));
const pendingBody = { type: "object", additionalProperties: false, required: ["pendingId"], properties: { pendingId: { type: "string", pattern: "^MP-[a-z0-9]+-[0-9a-f]{4}$" } } };

/** Behind the API token; every route needs the chat requester (memory is per chat user). */
export function registerMemoryRoutes(app: FastifyInstance, store: MemoryStore) {
  const who = (header: unknown, reply: FastifyReply): string | undefined => {
    const r = parseRequester(header);
    if (!r) void reply.code(400).send({ error: "no_requester", message: "Memory belongs to a chat user; no verified sender was given." });
    return r ? requesterKey(r) : undefined;
  };
  const run = async <T>(reply: FastifyReply, fn: () => T) => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof MemoryError) return reply.code(e.status).send({ error: e.code, message: e.message });
      throw e;
    }
  };

  app.get("/me/memory", async (req, reply) => {
    const r = who(req.headers["x-sunshine-requester"], reply);
    return r ? store.current(r) : reply;
  });

  app.get("/me/memory/history", async (req, reply) => {
    const r = who(req.headers["x-sunshine-requester"], reply);
    return r ? { versions: store.history(r) } : reply;
  });

  app.post<{ Body: { facts: PricingFacts } }>(
    "/me/memory/record",
    { schema: { body: { type: "object", additionalProperties: false, required: ["facts"], properties: { facts: { type: "object", additionalProperties: false, properties: factProps } } } } },
    async (req, reply) => {
      const r = who(req.headers["x-sunshine-requester"], reply);
      return r ? store.record(r, req.body.facts) : reply;
    },
  );

  app.post<{ Body: MemoryChanges }>(
    "/me/memory/propose",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          properties: {
            facts: { type: "object", additionalProperties: false, minProperties: 1, properties: allNullable(factProps) },
            prefs: { type: "object", additionalProperties: false, minProperties: 1, properties: allNullable(prefProps) },
          },
        },
      },
    },
    async (req, reply) => {
      const r = who(req.headers["x-sunshine-requester"], reply);
      if (!r) return reply;
      // The validator strips unknown keys (e.g. "apr"): if that leaves nothing, refuse outright.
      const { facts, prefs } = req.body;
      if ((!facts && !prefs) || (facts && !Object.keys(facts).length) || (prefs && !Object.keys(prefs).length)) {
        return reply.code(400).send({ error: "unknown_field", message: "Memory only holds the user's own pricing facts and preferences; rates and prices come from the engine." });
      }
      return store.propose(r, req.body);
    },
  );

  app.post<{ Body: { pendingId: string } }>("/me/memory/confirm", { schema: { body: pendingBody } }, async (req, reply) => {
    const r = who(req.headers["x-sunshine-requester"], reply);
    return r ? run(reply, () => store.confirm(r, req.body.pendingId)) : reply;
  });

  app.post<{ Body: { pendingId: string } }>("/me/memory/cancel", { schema: { body: pendingBody } }, async (req, reply) => {
    const r = who(req.headers["x-sunshine-requester"], reply);
    return r ? run(reply, () => store.cancel(r, req.body.pendingId)) : reply;
  });

  app.delete("/me/memory", async (req, reply) => {
    const r = who(req.headers["x-sunshine-requester"], reply);
    return r ? store.forget(r) : reply;
  });
}
