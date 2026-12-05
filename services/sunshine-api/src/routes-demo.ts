import { devaluedFx } from "@sunshine/pricing";
import type { Market, MarketsFile } from "@sunshine/shared";
import type { FastifyInstance } from "fastify";
import type { AgreementBook } from "./agreements.js";
import type { WeatherIndex } from "./performance.js";
import type { QuoteStore } from "./quotes.js";
import type { SiteStore } from "./sites.js";
import type { TelemetryStore } from "./telemetry.js";

/**
 * Demo controls (step 3.8): push the weather or the exchange rate on stage and watch the
 * payment respond. Only enabled with demo-length billing months (under a day): on a real
 * monthly deployment W comes from the satellite oracle and FX from the market, and these
 * routes don't exist. Every value set here is labelled "demo" wherever it is shown.
 * Behind the API token like every write.
 */
export const DEMO_MAX_EPOCH_SECONDS = 86_400;

export interface DemoDeps {
  file: MarketsFile;
  sites: SiteStore;
  telemetry: TelemetryStore;
  weather: WeatherIndex;
  agreements: AgreementBook;
  fx: Partial<Record<Market, number>>;
  quotes?: QuoteStore;
}

export function demoEnabled(telemetry: TelemetryStore): boolean {
  return telemetry.epochSeconds < DEMO_MAX_EPOCH_SECONDS;
}

export function registerDemoRoutes(app: FastifyInstance, d: DemoDeps) {
  if (!demoEnabled(d.telemetry)) return;
  const markets = Object.keys(d.file.markets) as Market[];

  /** This month's projected due for each affected agreement, so the effect is visible at once. */
  const preview = (siteIds: string[]) =>
    siteIds.flatMap((siteId) => {
      const a = d.agreements.forSite(siteId);
      const st = a && d.agreements.status(a.terms.agreementId);
      const cur = st?.current && "projectedDue" in st.current ? st.current : null;
      if (!a || !st) return [];
      return [
        {
          siteId,
          agreementId: a.terms.agreementId,
          month: st.current?.k ?? null,
          phase: st.current?.phase ?? st.state.status,
          installmentUsd: st.state.installmentUsd,
          projectedDueUsd: cur?.projectedDue?.dueUsd ?? null,
          projectedDueLocal: cur?.projectedFx?.dueLocal ?? null,
          rule: cur?.projectedDue?.rule ?? null,
          fxRule: cur?.projectedFx?.capped ? cur.projectedFx.rule : null,
        },
      ];
    });

  const status = () => {
    const t = d.telemetry;
    const idx = t.currentEpoch();
    return {
      enabled: true,
      epoch: { index: idx, seconds: t.epochSeconds, endsInSec: Math.max(0, Math.round((idx + 1) * t.epochSeconds - t.nowSec())) },
      weather: d.weather.list(),
      fx: Object.fromEntries(
        markets.map((m) => {
          const base = d.file.markets[m].fxLocalPerUsd;
          const now = d.fx[m] ?? base;
          return [m, { base, now, currencyChange: Math.round((base / now - 1) * 1000) / 1000, demo: d.fx[m] !== undefined }];
        }),
      ),
    };
  };

  app.get("/demo", async () => status());

  app.post<{ Body: { W: number; siteId?: string; scope?: "month" | "until-reset" } }>(
    "/demo/weather",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["W"],
          properties: {
            W: { type: "number", minimum: d.file.global.weatherFlex.wMin, maximum: d.file.global.weatherFlex.wMax },
            siteId: { type: "string", minLength: 1, maxLength: 60 },
            scope: { type: "string", enum: ["month", "until-reset"] },
          },
        },
      },
    },
    async (req, reply) => {
      const { W, siteId, scope = "until-reset" } = req.body;
      const targets = siteId ? [siteId] : d.sites.list().map((s) => s.siteId);
      if (siteId && !d.sites.get(siteId)) return reply.code(404).send({ error: "unknown_site" });
      const label = W < 0.95 ? "cloudier than normal" : W > 1.05 ? "sunnier than normal" : "typical";
      const source = `demo: set by the operator (${label}); production uses the satellite weather index`;
      const epoch = scope === "month" ? d.telemetry.currentEpoch() : "*";
      for (const s of targets) d.weather.set(s, epoch, { W, source });
      return { W, scope, epoch, sites: targets, effect: preview(targets) };
    },
  );

  app.post<{ Body: { market: Market; currencyChange?: number; localPerUsd?: number } }>(
    "/demo/fx",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["market"],
          properties: {
            market: { type: "string", enum: markets },
            /** Change in the local currency's value: -0.25 = it lost a quarter of its value. */
            currencyChange: { type: "number", minimum: -0.9, maximum: 1 },
            localPerUsd: { type: "number", exclusiveMinimum: 0, maximum: 1e7 },
          },
        },
      },
    },
    async (req, reply) => {
      const { market, currencyChange, localPerUsd } = req.body;
      if ((currencyChange === undefined) === (localPerUsd === undefined)) {
        return reply.code(400).send({ error: "give exactly one of currencyChange or localPerUsd" });
      }
      const base = d.file.markets[market].fxLocalPerUsd;
      d.fx[market] = Math.round((localPerUsd ?? devaluedFx(base, currencyChange!)) * 100) / 100;
      const sites = d.sites.list().filter((s) => s.market === market).map((s) => s.siteId);
      return { market, base, now: d.fx[market], effect: preview(sites) };
    },
  );

  // A fresh loan for a site: with 60-second months a 36-month loan is over in 36 minutes, so
  // the stage demo needs to start one again. Deletes that site's loan history (demo only).
  app.post<{ Body: { siteId: string } }>(
    "/demo/new-loan",
    { schema: { body: { type: "object", additionalProperties: false, required: ["siteId"], properties: { siteId: { type: "string", minLength: 1, maxLength: 60 } } } } },
    async (req, reply) => {
      const site = d.sites.get(req.body.siteId);
      if (!site) return reply.code(404).send({ error: "unknown_site" });
      d.agreements.removeForSite(site.siteId);
      const quote = site.quoteId ? d.quotes?.get(site.quoteId) : undefined;
      const a = d.agreements.open(site, quote);
      const t = d.telemetry;
      return {
        agreementId: a.terms.agreementId,
        tenorMonths: a.terms.tenorMonths,
        installmentUsd: a.terms.installmentUsd,
        apr: a.terms.apr,
        startsInSec: Math.max(0, Math.round(a.terms.startEpoch * t.epochSeconds - t.nowSec())),
      };
    },
  );

  app.post("/demo/reset", async () => {
    const weather = d.weather.clear();
    for (const m of markets) delete d.fx[m];
    return { reset: true, weatherOverrides: weather, status: status() };
  });
}
