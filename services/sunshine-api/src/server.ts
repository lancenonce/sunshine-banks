import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { loadMarkets, type Market, type MarketsFile } from "@sunshine/shared";
import { FORMULA_VERSION } from "@sunshine/pricing";
import { ClimatologyService, type Fetcher } from "./climatology.js";
import type { ApiEnv } from "./env.js";
import { QuoteStore } from "./quotes.js";
import { registerQuoteRoutes } from "./routes-quote.js";

export interface BuildOptions {
  env: ApiEnv;
  file?: MarketsFile;
  fetcher?: Fetcher;
  logger?: boolean;
}

export interface AppState {
  file: MarketsFile;
  quotes: QuoteStore;
  climatology: ClimatologyService;
  /** Live FX overrides set by /demo/fx (step 3.8). */
  fx: Partial<Record<Market, number>>;
}

export async function buildServer(opts: BuildOptions): Promise<{ app: FastifyInstance; state: AppState }> {
  const app = Fastify({ logger: opts.logger ?? false });
  const file = opts.file ?? loadMarkets();
  const state: AppState = {
    file,
    quotes: new QuoteStore(),
    climatology: new ClimatologyService({
      cacheDir: join(opts.env.dataDir, "cache"),
      offline: opts.env.offline,
      fetcher: opts.fetcher,
      log: (m) => app.log.warn(m),
    }),
    fx: {},
  };

  // Bearer auth for everything except health.
  app.addHook("onRequest", async (req, reply) => {
    if (!opts.env.apiToken || req.url === "/health") return;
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

  return { app, state };
}
