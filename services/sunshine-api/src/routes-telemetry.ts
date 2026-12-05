import type { FastifyInstance } from "fastify";
import type { Telemetry } from "@sunshine/shared";
import type { MonthPerformance } from "./performance.js";
import type { CommandQueue } from "./remote.js";
import { publicSite, type SiteInfo } from "./sites.js";
import type { TelemetryStore } from "./telemetry.js";

const watts = { type: "number", minimum: -1_000_000, maximum: 1_000_000 } as const;

export const telemetryBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["d", "t", "pW", "cW", "gW", "flags", "siteId"],
  properties: {
    d: { type: "string", minLength: 1, maxLength: 64 },
    siteId: { type: "string", minLength: 1, maxLength: 64 },
    t: { type: "integer", minimum: 0 },
    pW: watts,
    cW: watts,
    gW: watts,
    bW: watts,
    soc: { type: "number", minimum: 0, maximum: 100 },
    apps: { type: "array", maxItems: 25, items: { type: "integer", enum: [0, 1] } },
    v: { type: "number" },
    lux: { type: "number", minimum: 0 },
    flags: { type: "integer", minimum: 0, maximum: 65535 },
    inv: {
      type: "object",
      additionalProperties: false,
      properties: { pW: { type: "number" }, soc: { type: "number", minimum: 0, maximum: 100 } },
    },
  },
} as const;

/**
 * Live telemetry (spec §8.1 POST /telemetry, §10.2). Unsigned and display-only:
 * payments follow the satellite index, and signed statements arrive in step 3.9.
 */
export function registerTelemetryRoutes(
  app: FastifyInstance,
  store: TelemetryStore,
  commands: CommandQueue,
  /** This month's W, PR and self-consumption for a site. */
  performance?: (site: SiteInfo) => MonthPerformance,
) {
  app.post<{ Body: Telemetry & { siteId: string } }>("/telemetry", { schema: { body: telemetryBodySchema } }, async (req, reply) => {
    if (!store.getSite(req.body.siteId)) return reply.code(404).send({ error: `unknown site ${req.body.siteId}` });
    const live = store.ingest(req.body);
    // Remote-control commands ride back on the response: no extra connection to the device.
    return { ok: true, today: live.today, commands: commands.drain(req.body.siteId) };
  });

  app.get("/sites", async () => ({
    sites: store.listSites().map((s) => ({ ...publicSite(s), online: store.live(s.siteId)?.online ?? false })),
  }));

  // This month's weather index and performance ride along with live data (the dashboard shows W).
  const withPerf = <L extends { site: { siteId: string } }>(live: L) => {
    const site = performance && store.getSite(live.site.siteId);
    return site ? { ...live, performance: performance(site) } : live;
  };

  app.get<{ Params: { id: string } }>("/sites/:id/live", async (req, reply) => {
    const live = store.live(req.params.id);
    const site = store.getSite(req.params.id);
    if (!live || !site) return reply.code(404).send({ error: "site not found" });
    return withPerf(live);
  });

  app.get<{ Params: { id: string } }>("/sites/:id/recent", async (req, reply) => {
    if (!store.getSite(req.params.id)) return reply.code(404).send({ error: "site not found" });
    return { readings: store.recentReadings(req.params.id) };
  });

  // Dashboard feed: a snapshot on connect, then one message per reading.
  app.get("/ws", { websocket: true }, (socket) => {
    const send = (msg: unknown) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
    };
    send({ type: "snapshot", sites: store.listSites().flatMap((s) => { const l = store.live(s.siteId); return l ? [withPerf(l)] : []; }) });
    const off = store.onReading((live, reading) => send({ type: "telemetry", siteId: live.site.siteId, reading, live: withPerf(live) }));
    socket.on("close", off);
  });
}
