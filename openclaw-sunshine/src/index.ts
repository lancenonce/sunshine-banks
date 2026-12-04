import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { SunshineClient } from "./client.js";
import { readConfig } from "./config.js";
import { createQuoteTool } from "./tools/quote.js";

export default definePluginEntry({
  id: "sunshine",
  name: "Sunshine Banks",
  description: "Weather-attested solar financing",
  register(api) {
    const cfg = readConfig(api.pluginConfig);
    const client = new SunshineClient(cfg);
    api.registerTool(createQuoteTool(client));
    api.logger.info(`sunshine: tools registered against ${cfg.apiBaseUrl}`);
  },
});
