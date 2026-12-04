import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { SunshineClient } from "./client.js";
import { readConfig } from "./config.js";
import { createQuoteTool } from "./tools/quote.js";
import { createRemoteTools, REMOTE_TOOL_NAMES } from "./tools/remote.js";

export default definePluginEntry({
  id: "sunshine",
  name: "Sunshine Banks",
  description: "Weather-attested solar financing",
  register(api) {
    const cfg = readConfig(api.pluginConfig);
    const client = new SunshineClient(cfg);
    api.registerTool(createQuoteTool(client));
    // Built per turn from the host's context: the trusted chat sender decides whose system these
    // tools reach. The model can't pass or change it.
    api.registerTool((ctx) => createRemoteTools(client, ctx), {
      names: [...REMOTE_TOOL_NAMES],
      workspaceAccess: false,
    });
    api.logger.info(`sunshine: tools registered against ${cfg.apiBaseUrl}`);
  },
});
