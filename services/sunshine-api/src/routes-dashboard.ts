import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";

export const DASHBOARD_DIR = fileURLToPath(new URL("../../../dashboard", import.meta.url));

/** Only these files are served; no path from the request reaches the filesystem. */
const FILES: Record<string, string> = {
  "index.html": "text/html; charset=utf-8",
  "dashboard.css": "text/css; charset=utf-8",
  "dashboard.js": "text/javascript; charset=utf-8",
};

/** Judges' dashboard (spec §8.3): static files read fresh on each request, so edits show on reload. */
export function registerDashboardRoutes(app: FastifyInstance, dir: string = DASHBOARD_DIR) {
  const send = async (name: string, reply: import("fastify").FastifyReply) => {
    const type = FILES[name];
    if (!type) return reply.code(404).send({ error: "not found" });
    const body = await readFile(join(dir, name));
    return reply.type(type).header("cache-control", "no-store").send(body);
  };
  app.get("/", async (_req, reply) => send("index.html", reply));
  app.get<{ Params: { file: string } }>("/dashboard/:file", async (req, reply) => send(req.params.file, reply));
}
