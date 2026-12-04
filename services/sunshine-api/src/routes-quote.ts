import type { FastifyInstance } from "fastify";
import { findCity, MARKETS, type LoadItem, type Market, type MarketsFile, type QuoteInput } from "@sunshine/shared";
import { quote } from "@sunshine/pricing";
import type { ClimatologyService } from "./climatology.js";
import type { QuoteStore } from "./quotes.js";

/** Body accepted by POST /quote. Looser than QuoteInput so the agent can send city names and bare appliance names. */
export interface QuoteBody {
  market: Market;
  lat?: number;
  lon?: number;
  city?: string;
  gridSpendLocalPerMonth: number;
  generatorFuelLocalPerWeek?: number;
  outageHoursPerDay?: number;
  loads: Array<{ name: string; watts?: number; hoursPerDay?: number; daytimeShare?: number; count?: number }>;
  roofMaxKwp?: number;
  wantsBattery: boolean;
  requestedDepositUsd?: number;
  memoryRef?: string;
}

const num = (min?: number, max?: number) => ({ type: "number", ...(min !== undefined && { minimum: min }), ...(max !== undefined && { maximum: max }) });

export const quoteBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["market", "gridSpendLocalPerMonth", "loads", "wantsBattery"],
  properties: {
    market: { type: "string", enum: [...MARKETS] },
    lat: num(-90, 90),
    lon: num(-180, 180),
    city: { type: "string", minLength: 1, maxLength: 80 },
    gridSpendLocalPerMonth: num(0, 1e9),
    generatorFuelLocalPerWeek: num(0, 1e9),
    outageHoursPerDay: num(0, 24),
    loads: {
      type: "array",
      minItems: 1,
      maxItems: 40,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 40 },
          watts: num(0, 20_000),
          hoursPerDay: num(0, 24),
          daytimeShare: num(0, 1),
          count: { type: "integer", minimum: 1, maximum: 50 },
        },
      },
    },
    roofMaxKwp: num(0.25, 100),
    wantsBattery: { type: "boolean" },
    requestedDepositUsd: num(0, 1e7),
    memoryRef: { type: "string", maxLength: 120 },
  },
} as const;

export class BadRequest extends Error {
  statusCode = 400;
}

/** Resolve location and fill appliance defaults. Throws BadRequest with a message the agent can relay. */
export function normaliseQuoteBody(body: QuoteBody, file: MarketsFile): { input: QuoteInput; city?: string } {
  let lat = body.lat;
  let lon = body.lon;
  let city: string | undefined;
  if ((lat === undefined) !== (lon === undefined)) throw new BadRequest("send both lat and lon, or a city");
  if (lat === undefined || lon === undefined) {
    const name = body.city ?? file.markets[body.market].demoSite.city;
    const c = findCity(name, file);
    if (!c) {
      const known = Object.values(file.cities).filter((x) => x.market === body.market).map((x) => x.label);
      throw new BadRequest(`unknown city "${name}". Known cities: ${known.join(", ")}. Or share a location.`);
    }
    if (c.market !== body.market) throw new BadRequest(`${c.label} is not in market ${body.market}`);
    lat = c.lat;
    lon = c.lon;
    city = c.label;
  }

  const loads: LoadItem[] = body.loads.map((l) => {
    const d = file.appliances[l.name.trim().toLowerCase()];
    const watts = l.watts ?? d?.watts;
    const hoursPerDay = l.hoursPerDay ?? d?.hoursPerDay;
    if (watts === undefined || hoursPerDay === undefined) {
      throw new BadRequest(
        `appliance "${l.name}" needs watts and hoursPerDay (known appliances: ${Object.keys(file.appliances).join(", ")})`,
      );
    }
    return { name: l.name.trim().toLowerCase(), watts, hoursPerDay, daytimeShare: l.daytimeShare ?? d?.daytimeShare, count: l.count ?? 1 };
  });

  const input: QuoteInput = {
    market: body.market,
    lat,
    lon,
    gridSpendLocalPerMonth: body.gridSpendLocalPerMonth,
    generatorFuelLocalPerWeek: body.generatorFuelLocalPerWeek,
    outageHoursPerDay: body.outageHoursPerDay,
    loads,
    roofMaxKwp: body.roofMaxKwp,
    wantsBattery: body.wantsBattery,
    requestedDepositUsd: body.requestedDepositUsd,
    memoryRef: body.memoryRef,
  };
  return { input, city };
}

export function registerQuoteRoutes(app: FastifyInstance, deps: { file: MarketsFile; climatology: ClimatologyService; quotes: QuoteStore; fxLocalPerUsd: (m: Market) => number | undefined }) {
  app.post<{ Body: QuoteBody }>("/quote", { schema: { body: quoteBodySchema } }, async (req) => {
    const { input, city } = normaliseQuoteBody(req.body, deps.file);
    const clim = await deps.climatology.get(input.lat, input.lon);
    let q;
    try {
      q = quote(input, { file: deps.file, climatology: clim, fxLocalPerUsd: deps.fxLocalPerUsd(input.market) });
    } catch (e) {
      throw new BadRequest((e as Error).message);
    }
    const stored = deps.quotes.add({
      quote: q,
      location: { lat: input.lat, lon: input.lon, city },
      climatology: { source: q.climatologySource, sourceHash: clim?.sourceHash },
    });
    return { quoteId: stored.quoteId, createdAt: stored.createdAt, location: stored.location, climatology: stored.climatology, quote: q };
  });

  app.get<{ Params: { id: string } }>("/quotes/:id", async (req, reply) => {
    const q = deps.quotes.get(req.params.id);
    if (!q) return reply.code(404).send({ error: "quote not found" });
    return q;
  });
}
