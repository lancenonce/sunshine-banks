import type { FastifyInstance } from "fastify";
import type { AgreementBook } from "./agreements.js";

/**
 * Read endpoints for agreements and the pool (spec §8.1). Behind the API token: these carry
 * customers' loan terms. The public dashboard keeps to /sites.
 */
export function registerAgreementRoutes(app: FastifyInstance, book: AgreementBook) {
  app.get("/agreements", async () => {
    book.catchUpAll();
    return {
      agreements: book.list().map(({ terms: t, state: s }) => ({
        agreementId: t.agreementId,
        siteId: t.siteId,
        customerName: t.customerName,
        market: t.market,
        source: t.source,
        status: s.status,
        month: s.monthsClosed,
        tenorMonths: t.tenorMonths,
        principalUsd: t.principalUsd,
        outstandingUsd: s.outstandingUsd,
        apr: s.apr,
        installmentUsd: s.installmentUsd,
        weatherBalanceUsd: s.weatherBalanceUsd,
      })),
    };
  });

  app.get<{ Params: { id: string } }>("/agreements/:id", async (req, reply) => {
    const status = book.status(req.params.id);
    if (!status) return reply.code(404).send({ error: "agreement not found" });
    return status;
  });

  app.get("/pool/report", async () => book.poolReport());

  // Write actions: contract fixed now, chain behind them later. The bot's optional write tools
  // call these; until then they answer 501 with a sentence the bot relays.
  const later = (what: string, step: string) => async (_req: unknown, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) =>
    // `step` is for us (the build plan); customers only hear that it's coming.
    reply.code(501).send({ error: "not_available_yet", message: `${what} isn't available yet in this demo. Nothing was taken or changed.`, plannedStep: step });
  const address = { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" } as const;
  const body = (required: string[], properties: Record<string, unknown>) => ({
    schema: { body: { type: "object", additionalProperties: false, required, properties } },
  });

  app.post(
    "/agreements",
    body(["quoteId", "borrowerAddress"], { quoteId: { type: "string", maxLength: 64 }, borrowerAddress: address }),
    later("Signing a loan agreement", "3.6"),
  );
  app.post(
    "/agreements/:id/propose-approval",
    body(["reasoning"], { reasoning: { type: "string", minLength: 10, maxLength: 2000 } }),
    later("Proposing an agreement for approval", "3.6"),
  );
  app.post(
    "/pool/admit",
    body(["address", "amountUsd"], { address, amountUsd: { type: "number", minimum: 100, maximum: 1_000_000 } }),
    later("Investing in the pool", "3.6"),
  );
  app.post(
    "/pool/withdraw-request",
    body(["address", "amountUsd"], { address, amountUsd: { type: "number", exclusiveMinimum: 0, maximum: 1_000_000 } }),
    later("Withdrawing from the pool", "a later release"),
  );
}
