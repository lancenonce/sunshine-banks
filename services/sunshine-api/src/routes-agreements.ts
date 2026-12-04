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
}
