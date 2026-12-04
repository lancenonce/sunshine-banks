import { readEnv } from "./env.js";
import { buildServer } from "./server.js";

const env = readEnv();
const { app } = await buildServer({ env, logger: true });
if (!env.apiToken) app.log.warn("API_TOKEN not set: auth disabled (local dev only)");
await app.listen({ port: env.port, host: env.host });
