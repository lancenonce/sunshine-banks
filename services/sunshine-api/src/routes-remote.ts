import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { controllableAppliances, findAppliance } from "@sunshine/shared";
import type { AgreementBook } from "./agreements.js";
import type { MonthPerformance } from "./performance.js";
import { type CommandQueue, type LinkCodes, parseRequester, type Requester, requesterKey } from "./remote.js";
import { publicSite, type SiteInfo, type SiteStore } from "./sites.js";
import type { TelemetryStore } from "./telemetry.js";

export interface RemoteDeps {
  sites: SiteStore;
  telemetry: TelemetryStore;
  codes: LinkCodes;
  commands: CommandQueue;
  /** Remote control trusts the requester header only behind the API token. */
  apiTokenConfigured: boolean;
  agreements?: AgreementBook;
  /** This month's W, PR and self-consumption for a site. */
  performance?: (site: SiteInfo) => MonthPerformance;
  /** The requester's latest on-chain loan, if the chain is running (step 3.7). */
  onChain?: (requesterKey: string) => Promise<OnChainLoan | undefined>;
  /** The team's decision on the requester's latest accepted quote. */
  review?: (requesterKey: string) => { quoteId: string; status: string } | undefined;
}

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

const NOT_LINKED =
  "This chat account isn't linked to a solar system yet. Ask your installer or Sunshine Banks for a 6-digit link code, then send it here.";

/** Queue an appliance switch for a site's device; shared by /me (chat) and the admin route. */
function switchAppliance(deps: RemoteDeps, site: SiteInfo, appliance: string, on: boolean): { status: number; body: unknown } {
  const list = controllableAppliances(site.loads);
  const target = findAppliance(list, appliance);
  if (!target) {
    return {
      status: 404,
      body: {
        error: "unknown_appliance",
        message: `No appliance called "${appliance}". This system can switch: ${list.map((a) => a.label).join(", ")}.`,
        appliances: list.map((a) => a.label),
      },
    };
  }
  const live = deps.telemetry.live(site.siteId);
  if (!live?.online) {
    return {
      status: 409,
      body: {
        error: "device_offline",
        message: "Your system's meter is offline right now, so it can't take commands. Try again once it's back online.",
      },
    };
  }
  const current = live.appliances[target.index]?.on;
  const command = deps.commands.enqueue(site.siteId, { index: target.index, name: target.name, on });
  return {
    status: 200,
    body: {
      queued: true,
      command,
      appliance: target.label,
      alreadyInState: current === on,
      message: `${target.label} will switch ${on ? "on" : "off"} within a few seconds.`,
    },
  };
}

const switchSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    required: ["appliance", "on"],
    properties: { appliance: { type: "string", minLength: 1, maxLength: 64 }, on: { type: "boolean" } },
  },
} as const;

/**
 * Chat-facing routes (spec: borrower manages their system remotely). Every route acts only on
 * the site linked to the requester header; nothing here takes a site id from the caller.
 */
export function registerRemoteRoutes(app: FastifyInstance, deps: RemoteDeps) {
  // Guard: token configured, requester header valid. Runs before each /me handler.
  const requester = (req: FastifyRequest, reply: FastifyReply): Requester | undefined => {
    if (!deps.apiTokenConfigured) {
      reply.code(503).send({ error: "remote control is disabled: set API_TOKEN on the API and the plugin" });
      return undefined;
    }
    const who = parseRequester(req.headers["x-sunshine-requester"]);
    if (!who) {
      reply.code(400).send({ error: "missing or malformed x-sunshine-requester (expected <channel>:<senderId>)" });
      return undefined;
    }
    return who;
  };
  const linkedSite = (who: Requester, reply: FastifyReply): SiteInfo | undefined => {
    const site = deps.sites.findByOwner(who.channel, who.senderId);
    if (!site) reply.code(403).send({ error: "not_linked", message: NOT_LINKED });
    return site;
  };

  // Admin: issue a one-time link code for a site (pnpm customer link-code <siteId>).
  app.post<{ Params: { id: string } }>("/sites/:id/link-code", async (req, reply) => {
    if (!deps.sites.get(req.params.id)) return reply.code(404).send({ error: "site not found" });
    return deps.codes.issue(req.params.id);
  });

  app.post<{ Body: { code: string } }>(
    "/me/link",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["code"],
          properties: { code: { type: "string", pattern: "^\\s*[0-9]{6}\\s*$" } },
        },
      },
    },
    async (req, reply) => {
      const who = requester(req, reply);
      if (!who) return reply;
      const result = deps.codes.redeem(req.body.code, who);
      if ("error" in result) {
        return result.error === "locked"
          ? reply.code(429).send({ error: "too_many_attempts", message: "Too many wrong codes. Wait 10 minutes and try again." })
          : reply.code(400).send({ error: "invalid_code", message: "That code is wrong or has expired. Codes last 10 minutes." });
      }
      const site = deps.sites.addOwner(result.siteId, who.channel, who.senderId);
      return { linked: true, site: publicSite(site) };
    },
  );

  app.delete("/me/link", async (req, reply) => {
    const who = requester(req, reply);
    if (!who) return reply;
    const site = deps.sites.removeOwner(who.channel, who.senderId);
    if (!site) return reply.code(403).send({ error: "not_linked", message: NOT_LINKED });
    return { unlinked: true, siteId: site.siteId };
  });

  app.get("/me/system", async (req, reply) => {
    const who = requester(req, reply);
    if (!who) return reply;
    const site = linkedSite(who, reply);
    if (!site) return reply;
    const live = deps.telemetry.live(site.siteId);
    return deps.performance ? { ...live, performance: deps.performance(site) } : live;
  });

  // The requester's own loan: this month's due so far, weather balance, rate, recent months.
  app.get("/me/agreement", async (req, reply) => {
    const who = requester(req, reply);
    if (!who) return reply;
    const site = linkedSite(who, reply);
    if (!site) return reply;
    const a = deps.agreements?.forSite(site.siteId);
    const status = a && deps.agreements?.status(a.terms.agreementId);
    if (!status) return reply.code(404).send({ error: "no_agreement", message: "There's no loan agreement on this system yet." });
    const onChain = await deps.onChain?.(requesterKey(who)).catch(() => undefined);
    const review = deps.review?.(requesterKey(who));
    return { ...status, history: status.history.slice(-6), ...(onChain ? { onChain } : {}), ...(review ? { review } : {}) };
  });

  // Admin (API token): switch any site's appliance, e.g. `pnpm customer switch abuja-001 ac on`.
  app.post<{ Params: { id: string }; Body: { appliance: string; on: boolean } }>(
    "/sites/:id/appliances",
    { schema: switchSchema },
    async (req, reply) => {
      const site = deps.sites.get(req.params.id);
      if (!site) return reply.code(404).send({ error: "site not found" });
      const out = switchAppliance(deps, site, req.body.appliance, req.body.on);
      return reply.code(out.status).send(out.body);
    },
  );

  app.post<{ Body: { appliance: string; on: boolean } }>(
    "/me/appliances",
    { schema: switchSchema },
    async (req, reply) => {
      const who = requester(req, reply);
      if (!who) return reply;
      const site = linkedSite(who, reply);
      if (!site) return reply;
      const out = switchAppliance(deps, site, req.body.appliance, req.body.on);
      return reply.code(out.status).send(out.body);
    },
  );
}
