import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { SunshineClient } from "./client.js";
import { readConfig } from "./config.js";
import { createLoanTools, LOAN_TOOL_NAMES } from "./tools/loan.js";
import { createPoolTool } from "./tools/pool.js";
import { createQuoteTool } from "./tools/quote.js";
import { createRemoteTools, REMOTE_TOOL_NAMES } from "./tools/remote.js";
import { createWriteTools, WRITE_TOOL_NAMES } from "./tools/writes.js";

export default definePluginEntry({
  id: "sunshine",
  name: "Sunshine Banks",
  description: "Weather-attested solar financing",
  register(api) {
    const cfg = readConfig(api.pluginConfig);
    const client = new SunshineClient(cfg);
    api.registerTool(createQuoteTool(client));
    api.registerTool(createPoolTool(client));
    // Built per turn from the host's context: the trusted chat sender decides whose system and
    // loan these tools reach. The model can't pass or change it.
    api.registerTool((ctx) => [...createRemoteTools(client, ctx), ...createLoanTools(client, ctx)], {
      names: [...REMOTE_TOOL_NAMES, ...LOAN_TOOL_NAMES],
      workspaceAccess: false,
    });
    // Write actions are optional: an agent gets one only if its tools.allow names it.
    api.registerTool((ctx) => createWriteTools(client, ctx), {
      names: [...WRITE_TOOL_NAMES],
      optional: true,
      workspaceAccess: false,
    });
    api.logger.info(`sunshine: tools registered against ${cfg.apiBaseUrl}`);
  },
});
