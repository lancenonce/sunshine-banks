import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { SunshineClient } from "./client.js";
import { readConfig } from "./config.js";
import { createLoanTools, LOAN_TOOL_NAMES } from "./tools/loan.js";
import { createPoolTool } from "./tools/pool.js";
import { createQuoteTool } from "./tools/quote.js";
import { createRemoteTools, REMOTE_TOOL_NAMES } from "./tools/remote.js";
import { createMemoryHandlers, MEMORY_NAMESPACE, type MemoryTapCtx } from "./memory-hooks.js";
import { createMemoryTools, MEMORY_TOOL_NAMES } from "./tools/memory.js";
import { ACCEPT_TOOL_NAMES, createAcceptTools } from "./tools/accept.js";
import { APPROVAL_NAMESPACE, createApprovalHandlers, type ApprovalTapCtx } from "./approval-hooks.js";
import { createWhyTools, WHY_TOOL_NAMES } from "./tools/why.js";
import { createWriteTools, WRITE_TOOL_NAMES } from "./tools/writes.js";
import { CallOwners, CARD_NAMESPACE, createWorkCardHandlers, stampOwners, type NoticeRuntime, type TelegramTapCtx } from "./workcard-hooks.js";

export default definePluginEntry({
  id: "sunshine",
  name: "Sunshine Banks",
  description: "Weather-attested solar financing",
  register(api) {
    const cfg = readConfig(api.pluginConfig);
    const client = new SunshineClient(cfg);
    // Every tool is built per turn so its calls can be tied to the verified chat sender (work
    // cards belong to whoever caused them). The model can't pass or change the sender.
    const owners = new CallOwners();
    api.registerTool((ctx) => stampOwners([createQuoteTool(client, ctx)], ctx, owners), { names: ["sunshine_quote"], workspaceAccess: false });
    api.registerTool((ctx) => stampOwners([createPoolTool(client, ctx)], ctx, owners), { names: ["sunshine_pool_report"], workspaceAccess: false });
    // The trusted chat sender decides whose system and loan these tools reach.
    api.registerTool(
      (ctx) =>
        stampOwners(
          [...createRemoteTools(client, ctx), ...createLoanTools(client, ctx), ...createWhyTools(client, ctx), ...createMemoryTools(client, ctx), ...createAcceptTools(client, ctx)],
          ctx,
          owners,
        ),
      { names: [...REMOTE_TOOL_NAMES, ...LOAN_TOOL_NAMES, ...WHY_TOOL_NAMES, ...MEMORY_TOOL_NAMES, ...ACCEPT_TOOL_NAMES], workspaceAccess: false },
    );
    // Write actions are optional: an agent gets one only if its tools.allow names it.
    api.registerTool((ctx) => stampOwners(createWriteTools(client, ctx), ctx, owners), {
      names: [...WRITE_TOOL_NAMES],
      optional: true,
      workspaceAccess: false,
    });
    // Visible work: a card after each Sunshine Banks tool call, with Show math / Why? buttons.
    const cards = createWorkCardHandlers({ client, runtime: api.runtime.system as unknown as NoticeRuntime, log: api.logger, owners });
    api.on("after_tool_call", (event, ctx) => cards.afterToolCall(event, ctx));
    api.registerInteractiveHandler({
      channel: "telegram",
      namespace: CARD_NAMESPACE,
      handler: (ctx: unknown) => cards.onTelegramTap(ctx as TelegramTapCtx),
    });
    api.registerCommand({
      name: "why",
      description: "Explain a Sunshine Banks decision: /why, or /why <quote or card id>",
      acceptsArgs: true,
      requireAuth: false,
      handler: (ctx) => cards.whyCommand(ctx),
    });
    // Editable memory: diff + Confirm card for pricing changes, re-quote on confirm, /memory.
    const memory = createMemoryHandlers({ client, runtime: api.runtime.system as unknown as NoticeRuntime, log: api.logger });
    api.on("after_tool_call", (event, ctx) => memory.afterToolCall(event, ctx));
    api.registerInteractiveHandler({
      channel: "telegram",
      namespace: MEMORY_NAMESPACE,
      handler: (ctx: unknown) => memory.onTelegramTap(ctx as MemoryTapCtx),
    });
    api.registerCommand({
      name: "memory",
      description: "See and edit what Sunshine Banks remembers about you: /memory, /memory history, /memory forget",
      acceptsArgs: true,
      requireAuth: false,
      handler: (ctx) => memory.memoryCommand(ctx),
    });
    // Admin group Approve / Reject (the API checks the tap came from the admin group).
    const approvals = createApprovalHandlers({ client });
    api.registerInteractiveHandler({
      channel: "telegram",
      namespace: APPROVAL_NAMESPACE,
      handler: (ctx: unknown) => approvals.onTelegramTap(ctx as ApprovalTapCtx),
    });
    api.logger.info(`sunshine: tools registered against ${cfg.apiBaseUrl}`);
  },
});
