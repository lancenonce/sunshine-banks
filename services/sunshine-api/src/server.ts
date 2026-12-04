import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import { epochSeconds, loadMarkets, type Market, type MarketsFile } from "@sunshine/shared";
import { FORMULA_VERSION } from "@sunshine/pricing";
import { ClimatologyService, type Fetcher } from "./climatology.js";
import type { ApiEnv } from "./env.js";
import { QuoteStore } from "./quotes.js";
import { registerQuoteRoutes } from "./routes-quote.js";
import { registerDashboardRoutes } from "./routes-dashboard.js";
import { registerRemoteRoutes } from "./routes-remote.js";
import { registerSiteRoutes } from "./routes-sites.js";
import { CommandQueue, LinkCodes } from "./remote.js";
import { registerTelemetryRoutes } from "./routes-telemetry.js";
import { SiteStore } from "./sites.js";
import { TelemetryStore } from "./telemetry.js";

export interface BuildOptions {
  env: ApiEnv;
  file?: MarketsFile;
  fetcher?: Fetcher;
  logger?: boolean;
  /** Clock override for tests, unix seconds. */
  now?: () => number;
  /** Billing-month length override; defaults to epochSeconds() (60 s demo, EPOCH_SECONDS env). */
  epochSeconds?: number;
}

export interface AppState {
  file: MarketsFile;
  quotes: QuoteStore;
  climatology: ClimatologyService;
  sites: SiteStore;
  telemetry: TelemetryStore;
  /** Live FX overrides set by /demo/fx (step 3.8). */
  fx: Partial<Record<Market, number>>;
}

export async function buildServer(opts: BuildOptions): Promise<{ app: FastifyInstance; state: AppState }> {
  const app = Fastify({ logger: opts.logger ?? false });
  const file = opts.file ?? loadMarkets();
  const sites = new SiteStore(file, join(opts.env.dataDir, "sites.json"));
  const clock = opts.now ?? (() => Date.now() / 1000);
  const commands = new CommandQueue(clock);
  const codes = new LinkCodes(clock);
  const state: AppState = {
    file,
    quotes: new QuoteStore(),
    climatology: new ClimatologyService({
      cacheDir: join(opts.env.dataDir, "cache"),
      offline: opts.env.offline,
      fetcher: opts.fetcher,
      log: (m) => app.log.warn(m),
    }),
    sites,
    telemetry: new TelemetryStore(file, sites, opts.now, opts.epochSeconds ?? epochSeconds(file, { env: process.env })),
    fx: {},
  };

  await app.register(websocket);

  // Bearer auth for everything except health and the unsigned, display-only device/dashboard feeds.
  const PUBLIC = new Set(["/health", "/telemetry", "/ws"]);
  app.addHook("onRequest", async (req, reply) => {
    const path = req.url.split("?")[0] ?? req.url;
    const publicRead = req.method === "GET" && (path === "/" || path.startsWith("/dashboard/") || path.startsWith("/sites"));
    if (!opts.env.apiToken || PUBLIC.has(path) || publicRead) return;
    if (req.headers.authorization !== `Bearer ${opts.env.apiToken}`) {
      return reply.code(401).send({ error: "unauthorised" });
    }
  });

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, _req, reply) => {
    const status = err.statusCode ?? 500;
    if (status >= 500) app.log.error(err);
    reply.code(status).send({ error: status >= 500 ? "internal error" : err.message });
  });

  app.get("/health", async () => ({ ok: true, formulaVersion: FORMULA_VERSION, configVersion: file.version }));

  app.get("/markets", async () => ({
    version: file.version,
    markets: Object.fromEntries(
      Object.entries(file.markets).map(([k, m]) => [
        k,
        { name: m.name, currency: m.currency, fxLocalPerUsd: state.fx[k as Market] ?? m.fxLocalPerUsd, maxTenorMonths: m.maxTenorMonths },
      ]),
    ),
    appliances: file.appliances,
    cities: file.cities,
  }));

  registerQuoteRoutes(app, { file, climatology: state.climatology, quotes: state.quotes, fxLocalPerUsd: (m) => state.fx[m] });
  registerTelemetryRoutes(app, state.telemetry, commands);
  registerSiteRoutes(app, { sites, telemetry: state.telemetry, quotes: state.quotes, commands });
  registerRemoteRoutes(app, { sites, telemetry: state.telemetry, codes, commands, apiTokenConfigured: !!opts.env.apiToken });
  registerDashboardRoutes(app);

  return { app, state };
}
