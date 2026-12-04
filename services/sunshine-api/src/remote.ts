import { randomInt } from "node:crypto";

/**
 * Remote control from chat. The plugin forwards the host-verified chat sender (OpenClaw's
 * requesterSenderId) as `x-sunshine-requester: <channel>:<senderId>`. Only the plugin holds the
 * API token, so the header can't be forged by anyone else; the model never chooses a site.
 */
export interface Requester {
  channel: string;
  senderId: string;
}

const REQUESTER_RE = /^([a-z][a-z0-9-]{0,31}):([A-Za-z0-9_.@+-]{1,128})$/;

export function parseRequester(header: unknown): Requester | undefined {
  if (typeof header !== "string") return undefined;
  const m = REQUESTER_RE.exec(header.trim());
  return m ? { channel: m[1]!, senderId: m[2]! } : undefined;
}

export const requesterKey = (r: Requester) => `${r.channel}:${r.senderId}`;

const CODE_TTL_SEC = 10 * 60;
/** Wrong codes allowed per requester per window before a lockout (6 digits = 1e6 guesses). */
const MAX_FAILURES = 5;
const FAILURE_WINDOW_SEC = 10 * 60;

/** One-time 6-digit codes that link a chat account to a customer site. In memory by design. */
export class LinkCodes {
  private codes = new Map<string, { siteId: string; expiresAt: number }>();
  private failures = new Map<string, { count: number; since: number }>();

  constructor(private readonly now: () => number) {}

  issue(siteId: string): { code: string; expiresAt: number } {
    this.sweep();
    // A site has at most one live code: a new one replaces the old.
    for (const [c, v] of this.codes) if (v.siteId === siteId) this.codes.delete(c);
    let code: string;
    do code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    while (this.codes.has(code));
    const expiresAt = this.now() + CODE_TTL_SEC;
    this.codes.set(code, { siteId, expiresAt });
    return { code, expiresAt };
  }

  /** Single use. Returns the site, or why it failed. */
  redeem(code: string, who: Requester): { siteId: string } | { error: "locked" | "invalid" } {
    this.sweep();
    const key = requesterKey(who);
    const f = this.failures.get(key);
    if (f && f.count >= MAX_FAILURES && this.now() - f.since < FAILURE_WINDOW_SEC) return { error: "locked" };
    const entry = this.codes.get(code.trim());
    if (!entry) {
      const fresh = !f || this.now() - f.since >= FAILURE_WINDOW_SEC;
      this.failures.set(key, fresh ? { count: 1, since: this.now() } : { count: f.count + 1, since: f.since });
      return { error: "invalid" };
    }
    this.codes.delete(code.trim());
    this.failures.delete(key);
    return { siteId: entry.siteId };
  }

  private sweep() {
    const t = this.now();
    for (const [c, v] of this.codes) if (v.expiresAt <= t) this.codes.delete(c);
  }
}

export interface ApplianceCommand {
  id: string;
  type: "appliance";
  index: number;
  name: string;
  on: boolean;
  /** Unix seconds. */
  createdAt: number;
}

/** Commands not picked up within this long are dropped (device went away). */
const COMMAND_TTL_SEC = 60;

/**
 * Per-site queue of commands for the device. Delivered in the response to the device's next
 * telemetry post (no extra connection); a newer command for the same appliance replaces an
 * undelivered older one.
 */
export class CommandQueue {
  private pending = new Map<string, ApplianceCommand[]>();
  private seq = 0;

  constructor(private readonly now: () => number) {}

  enqueue(siteId: string, cmd: Omit<ApplianceCommand, "id" | "createdAt" | "type">): ApplianceCommand {
    const full: ApplianceCommand = { id: `C-${++this.seq}`, type: "appliance", createdAt: this.now(), ...cmd };
    const list = (this.pending.get(siteId) ?? []).filter((c) => c.index !== cmd.index);
    list.push(full);
    this.pending.set(siteId, list);
    return full;
  }

  /** Hand pending commands to the device and forget them. */
  drain(siteId: string): ApplianceCommand[] {
    const list = (this.pending.get(siteId) ?? []).filter((c) => this.now() - c.createdAt <= COMMAND_TTL_SEC);
    this.pending.delete(siteId);
    return list;
  }

  clear(siteId: string) {
    this.pending.delete(siteId);
  }
}
