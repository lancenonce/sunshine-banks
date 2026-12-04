import type { FastifyInstance } from "fastify";
import type { AgreementBook } from "./agreements.js";
import type { QuoteStore } from "./quotes.js";
import type { CommandQueue } from "./remote.js";
import { publicSite, SiteError, type RegisterSite, type SiteStore } from "./sites.js";
import type { TelemetryStore } from "./telemetry.js";

const registerSchema = {
  type: "object",
  additionalProperties: false,
  required: ["customerName", "kwp"],
  properties: {
    customerName: { type: "string", minLength: 1, maxLength: 80 },
    city: { type: "string", minLength: 1, maxLength: 64 },
    lat: { type: "number", minimum: -90, maximum: 90 },
    lon: { type: "number", minimum: -180, maximum: 180 },
    cityLabel: { type: "string", maxLength: 64 },
    market: { type: "string", enum: ["RW", "NG"] },
    kwp: { type: "number", exclusiveMinimum: 0, maximum: 100 },
    batteryKwh: { type: "number", minimum: 0, maximum: 200 },
    quoteId: { type: "string", maxLength: 64 },
    paymentLocal: { type: "number", minimum: 0 },
    costPerKwhLocal: { type: "number", exclusiveMinimum: 0 },
  },
} as const;

const acceptSchema = {
  type: "object",
  additionalProperties: false,
  required: ["customerName"],
  properties: { customerName: { type: "string", minLength: 1, maxLength: 80 } },
} as const;

/**
 * Customer sites (writes need the API token; reads stay public for the dashboard).
 * A site is booked from an accepted quote, or registered directly for demos.
 */
export function registerSiteRoutes(
  app: FastifyInstance,
  deps: { sites: SiteStore; telemetry: TelemetryStore; quotes: QuoteStore; commands: CommandQueue; agreements: AgreementBook },
) {
  const create = (body: RegisterSite) => {
    try {
      return deps.sites.register(body);
    } catch (e) {
      if (e instanceof SiteError) throw Object.assign(new Error(e.message), { statusCode: 400 });
      throw e;
    }
  };

  app.post<{ Body: RegisterSite }>("/sites", { schema: { body: registerSchema } }, async (req, reply) => {
    const site = create(req.body);
    const agreement = deps.agreements.open(site);
    return reply.code(201).send({ site: publicSite(site), agreementId: agreement.terms.agreementId });
  });

  app.delete<{ Params: { id: string } }>("/sites/:id", async (req, reply) => {
    if (!deps.sites.remove(req.params.id)) return reply.code(404).send({ error: "site not found" });
    deps.telemetry.forget(req.params.id);
    deps.commands.clear(req.params.id);
    deps.agreements.removeForSite(req.params.id);
    return { ok: true };
  });

  // Book the customer's site from the system their accepted quote offered.
  app.post<{ Params: { id: string }; Body: { customerName: string } }>(
    "/quotes/:id/accept",
    { schema: { body: acceptSchema } },
    async (req, reply) => {
      const stored = deps.quotes.get(req.params.id);
      if (!stored) return reply.code(404).send({ error: "quote not found" });
      if (stored.quote.status !== "ok") return reply.code(409).send({ error: "this quote has no affordable offer to accept" });
      const existing = deps.sites.list().find((s) => s.quoteId === stored.quoteId);
      if (existing) return { site: publicSite(existing), agreementId: deps.agreements.open(existing, stored).terms.agreementId };
      const { offer, currency, currencySymbol } = stored.quote;
      const site = create({
        customerName: req.body.customerName,
        lat: stored.location.lat,
        lon: stored.location.lon,
        cityLabel: stored.location.city,
        market: stored.quote.market,
        kwp: offer.kwp,
        batteryKwh: offer.batteryKwh,
        quoteId: stored.quoteId,
        economics: {
          currency,
          currencySymbol,
          costPerKwhLocal: offer.affordability.effectiveCostPerKwh,
          paymentLocal: offer.price.installmentLocal,
          expectedSavingLocal: offer.affordability.cDisplaced,
          source: "quote",
        },
        loads: stored.quote.input.loads,
      });
      const agreement = deps.agreements.open(site, stored);
      return reply.code(201).send({ site: publicSite(site), agreementId: agreement.terms.agreementId });
    },
  );
}
