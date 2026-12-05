import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import { epochSeconds, loadMarkets, type Market, type MarketsFile } from "@sunshine/shared";
import { FORMULA_VERSION } from "@sunshine/pricing";
import { AgreementBook } from "./agreements.js";
import { ClimatologyService, type Fetcher } from "./climatology.js";
import { openDb, type Db } from "./db.js";
import type { ApiEnv } from "./env.js";
import { monthPerformance, WeatherIndex } from "./performance.js";
import { QuoteStore } from "./quotes.js";
import { registerAgreementRoutes } from "./routes-agreements.js";
import { registerQuoteRoutes } from "./routes-quote.js";
import { registerDashboardRoutes } from "./routes-dashboard.js";
import { registerRemoteRoutes } from "./routes-remote.js";
import { registerSiteRoutes } from "./routes-sites.js";
import { CommandQueue, LinkCodes } from "./remote.js";
import { registerTelemetryRoutes } from "./routes-telemetry.js";
import { SiteStore, type SiteInfo } from "./sites.js";
import { TelemetryStore } from "./telemetry.js";
import { registerWorkCardRoutes, WorkCardStore } from "./workcards.js";
import { MemoryStore, registerMemoryRoutes } from "./memory.js";
import { registerDemoRoutes } from "./routes-demo.js";
import { Chain } from "./chain.js";
import { registerChainRoutes } from "./routes-chain.js";
import { Keeper, LOAN_STATUS } from "./keeper.js";
import { ChainFeedSource } from "./chain-feed.js";
import { fromUsd6 } from "./chain.js";
import type { ChainLoanRecord } from "./routes-chain.js";
import { ApprovalBook, registerApprovalRoutes } from "./approvals.js";
import { TelegramNotifier, type Notifier } from "./telegram.js";

export interface BuildOptions {
  env: ApiEnv;
  file?: MarketsFile;
  fetcher?: Fetcher;
  logger?: boolean;
  /** Clock override for tests, unix seconds. */
  now?: () => number;
  /** Billing-month length override; defaults to epochSeconds() (60 s demo, EPOCH_SECONDS env). */
  epochSeconds?: number;
  /** Where approval messages go; defaults to Telegram with TG_BORROWER_TOKEN. */
  notifier?: Notifier;
  /** Chain access: a Chain, null for none (tests), or omitted to load from env. */
  chain?: Chain | null;
  /** Keeper pass interval; 0 = don't schedule (tests call keeper.tick()). Default 5 s. */
  keeperIntervalMs?: number;
}

export interface AppState {
  file: MarketsFile;
  quotes: QuoteStore;
  climatology: ClimatologyService;
  sites: SiteStore;
  telemetry: TelemetryStore;
  db: Db;
  agreements: AgreementBook;
  weather: WeatherIndex;
  /** Live FX overrides set by /demo/fx (step 3.8). */
  fx: Partial<Record<Market, number>>;
}

export async function buildServer(opts: BuildOptions): Promise<{ app: FastifyInstance; state: AppState; keeper?: Keeper }> {
  const app = Fastify({ logger: opts.logger ?? false });
  const file = opts.file ?? loadMarkets();
  const sites = new SiteStore(file, join(opts.env.dataDir, "sites.json"));
  const clock = opts.now ?? (() => Date.now() / 1000);
  const commands = new CommandQueue(clock);
  const codes = new LinkCodes(clock);
  const db = openDb(join(opts.env.dataDir, "sunshine.db"));
  const weather = new WeatherIndex();
  const fx: AppState["fx"] = {};
  const telemetry = new TelemetryStore(file, sites, opts.now, opts.epochSeconds ?? epochSeconds(file, { env: process.env }), db);
  const agreements = new AgreementBook({
    db,
    file,
    sites,
    telemetry,
    weather,
    fxNow: (m) => fx[m] ?? file.markets[m].fxLocalPerUsd,
  });
  agreements.openMissing();
  const state: AppState = {
    file,
    quotes: new QuoteStore(db),
    climatology: new ClimatologyService({
      cacheDir: join(opts.env.dataDir, "cache"),
      offline: opts.env.offline,
      fetcher: opts.fetcher,
      log: (m) => app.log.warn(m),
    }),
    sites,
    telemetry,
    db,
    agreements,
    weather,
    fx,
  };

  // Close finished billing months as they end, not only when someone reads them.
  const ticker = setInterval(() => {
    try {
      agreements.catchUpAll();
    } catch (e) {
      app.log.error(e);
    }
  }, Math.max(1, telemetry.epochSeconds / 4) * 1000);
  ticker.unref();
  app.addHook("onClose", async () => {
    clearInterval(ticker);
    db.close();
  });

  await app.register(websocket);

  // Bearer auth for everything except health and the unsigned, display-only device/dashboard feeds.
  const PUBLIC = new Set(["/health", "/telemetry", "/ws"]);
  app.addHook("onRequest", async (req, reply) => {
    const path = req.url.split("?")[0] ?? req.url;
    const publicRead = req.method === "GET" && (path === "/" || path.startsWith("/dashboard/") || path.startsWith("/sites") || path === "/chain/feed");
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
  const performanceNow = (site: SiteInfo) => {
    const idx = telemetry.currentEpoch();
    const elapsed = Math.max(1, telemetry.nowSec() - idx * telemetry.epochSeconds);
    return monthPerformance(site, idx, telemetry.monthTotals(site.siteId, idx), telemetry, weather, file, elapsed);
  };
  registerTelemetryRoutes(app, telemetry, commands, performanceNow);
  registerSiteRoutes(app, { sites, telemetry, quotes: state.quotes, commands, agreements });
  registerAgreementRoutes(app, agreements);
  const cards = new WorkCardStore(db);
  registerWorkCardRoutes(app, cards);
  const notifier = opts.notifier ?? new TelegramNotifier(opts.env.telegramToken, (m) => app.log.warn(m));
  const approvals = new ApprovalBook({ db, quotes: state.quotes, cards, notifier, adminChatId: opts.env.adminChatId });
  registerApprovalRoutes(app, approvals);
  const chain =
    opts.chain !== undefined
      ? opts.chain ?? undefined
      : Chain.fromEnv({ rpcUrl: opts.env.rpcUrl ?? "http://127.0.0.1:8545", deploymentFile: opts.env.deploymentFile, keys: opts.env.chainKeys });
  if (chain) app.log.info(`chain: ${chain.d.contracts.policyGuard} on chain ${chain.d.chainId}`);
  registerChainRoutes(app, { db, chain, quotes: state.quotes, cards, approvals, sites, notifier, adminChatId: opts.env.adminChatId });
  // Public: everything in the feed is on the chain anyway.
  const feed = new ChainFeedSource(chain, () => telemetry.nowSec());
  app.get("/chain/feed", async () => feed.feed());
  const keeper = chain
    ? new Keeper({ db, chain, agreements, sites, quotes: state.quotes, notifier, now: () => telemetry.nowSec(), log: (m) => app.log.info(m) })
    : undefined;
  const keeperMs = opts.keeperIntervalMs ?? 5_000;
  if (keeper && keeperMs > 0) {
    const t = setInterval(() => void keeper.tick(), keeperMs);
    app.addHook("onClose", async () => clearInterval(t));
  }
  registerMemoryRoutes(app, new MemoryStore(db));
  registerDemoRoutes(app, { file, sites, telemetry, weather, agreements, fx, quotes: state.quotes });
  registerRemoteRoutes(app, {
    sites,
    telemetry,
    codes,
    commands,
    apiTokenConfigured: !!opts.env.apiToken,
    agreements,
    performance: performanceNow,
    review: (key) => {
      const mine = approvals.list(key);
      const a = mine.find((x) => x.status === "approved") ?? mine[0];
      return a ? { quoteId: a.quoteId, status: a.status } : undefined;
    },
    onChain: chain
      ? async (key) => {
          const row = db.prepare("SELECT body FROM chain_loans WHERE requester = ? ORDER BY created_at DESC LIMIT 1").get(key) as { body: string } | undefined;
          if (!row) return undefined;
          const rec = JSON.parse(row.body) as ChainLoanRecord;
          const l = await chain.loan(rec.loanId);
          if (l.status === 0) return undefined;
          return {
            loanId: rec.loanId,
            status: LOAN_STATUS[l.status] ?? "unknown",
            payBox: rec.payBox,
            depositUsd: rec.depositUsd,
            depositPaidUsd: fromUsd6(l.depositPaid),
            owedUsd: fromUsd6(l.outstanding),
            overdueUsd: fromUsd6(l.arrears),
            paidAheadUsd: fromUsd6(l.credit),
            paidTotalUsd: fromUsd6(l.paidTotal),
          };
        }
      : undefined,
  });
  registerDashboardRoutes(app);

  return { app, state, keeper };
}
