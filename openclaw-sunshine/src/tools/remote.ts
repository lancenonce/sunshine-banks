import { Type, type Static } from "typebox";
import { SunshineApiError, type MySystem, type SunshineClient } from "../client.js";
import { failure, type ToolResult } from "./result.js";

/**
 * Remote management of the borrower's own solar system from chat. Built per turn by a tool
 * factory so the requester comes from the host's trusted context (requesterSenderId), never
 * from model arguments. No tool here accepts a site, customer or account parameter.
 */
export interface RequesterContext {
  requesterSenderId?: string;
  messageChannel?: string;
}

export const REMOTE_TOOL_NAMES = ["sunshine_link_system", "sunshine_my_system", "sunshine_set_appliance"] as const;

/** "<channel>:<senderId>" for the API, or undefined if the host gave no verified sender. */
export function requesterFrom(ctx: RequesterContext): string | undefined {
  const sender = ctx.requesterSenderId?.trim();
  if (!sender) return undefined;
  const channel = (ctx.messageChannel ?? "chat").toLowerCase().replace(/[^a-z0-9-]/g, "") || "chat";
  return `${channel}:${sender}`;
}

/** Said whenever the meter reports no panel: never present that as "0 W of sun". */
export const NO_PANEL_LINE =
  "The solar panel isn't connected to the meter, so solar can't be measured right now. Ask the user to check the panel connection (in the demo: plug the light sensor into Port A on the device).";

export const NO_SENDER =
  "this chat has no verified sender, so personal system controls are unavailable here. Ask the user to message the bot directly in Telegram.";

export function apiFailure(tool: string, e: unknown): ToolResult {
  if (e instanceof SunshineApiError) {
    if (e.code === "not_linked") {
      return failure(
        tool,
        `${e.message} Ask the user for the 6-digit link code from their installer, then call sunshine_link_system.`,
      );
    }
    return failure(tool, e.message);
  }
  return failure(tool, (e as Error).message);
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const watts = (w: number) => (Math.abs(w) >= 1000 ? `${(Math.abs(w) / 1000).toFixed(1)} kW` : `${Math.round(Math.abs(w))} W`);

/** Plain-language status the model relays; all numbers come from the API. */
export function systemText(s: MySystem): string {
  const sym = s.site.economics.currencySymbol;
  const money = (n: number) => `${sym}${Math.round(n).toLocaleString("en-US")}`;
  const sys = `${s.site.kwp} kWp${s.site.batteryKwh ? ` + ${s.site.batteryKwh} kWh battery` : ""}`;
  const lines = [`${s.site.customer.name}'s system (${s.site.city}, ${sys}): ${s.online ? "online" : "OFFLINE"}.`];
  if (s.last) {
    const when = new Date(s.last.receivedAt * 1000).toISOString().slice(11, 16);
    if (!s.online) lines.push(`Last reading at ${when} UTC; the meter isn't reporting right now.`);
    const parts = [s.panel === "missing" ? "solar not measured (no panel connected)" : `solar ${watts(s.last.pW)}`, `home using ${watts(s.last.cW)}`];
    if (s.last.soc != null) {
      const b = s.last.bW ?? 0;
      parts.push(`battery ${Math.round(s.last.soc)}%${b > 5 ? ` (charging ${watts(b)})` : b < -5 ? ` (powering the home ${watts(b)})` : ""}`);
    }
    parts.push(s.last.gW > 5 ? `grid importing ${watts(s.last.gW)}` : s.last.gW < -5 ? `exporting ${watts(s.last.gW)}` : "grid not used");
    lines.push(`Now: ${parts.join(", ")}.`);
    if (s.panel === "missing") lines.push(NO_PANEL_LINE);
  } else {
    lines.push("No readings from the meter yet.");
  }
  const apps = s.appliances.map((a) => `${a.label} ${a.on == null ? "unknown" : a.on ? "on" : "off"}`);
  lines.push(`Appliances: ${apps.join(", ")}.`);
  lines.push(`Saved today: ${money(s.today.savedLocal)} (solar used: ${(s.today.whFromSolar / 1000).toFixed(2)} kWh).`);
  const m = s.month;
  lines.push(
    `This month so far: saved ${money(m.savedLocal)} of the ${money(m.paymentLocal)} payment` +
      (m.sunIndex == null ? "." : `, sun ${pct(m.sunIndex)} of normal.`),
  );
  if (s.lastMonth && s.lastMonth.coverage >= 0.5) {
    const lm = s.lastMonth;
    lines.push(
      `Last month: saved ${money(lm.savedLocal)} vs ${money(lm.paymentLocal)} payment (${lm.savedLocal >= lm.paymentLocal ? "covered" : "short"}).`,
    );
  }
  lines.push("", "Relay these figures exactly. In this demo one month lasts one minute. Offer to switch an appliance on or off.");
  return lines.join("\n");
}

export const LinkParams = Type.Object(
  { code: Type.String({ pattern: "^\\s*[0-9]{6}\\s*$", description: "The 6-digit link code the user sent." }) },
  { additionalProperties: false },
);
export const SetApplianceParams = Type.Object(
  {
    appliance: Type.String({ minLength: 1, maxLength: 64, description: 'Appliance as the user named it, e.g. "AC", "the fridge", "lights".' }),
    on: Type.Boolean({ description: "true to switch on, false to switch off." }),
  },
  { additionalProperties: false },
);
const NoParams = Type.Object({}, { additionalProperties: false });

export function createRemoteTools(client: SunshineClient, ctx: RequesterContext) {
  const requester = requesterFrom(ctx);

  const link = {
    name: "sunshine_link_system",
    label: "Link my solar system",
    description:
      "Link this chat to the user's solar system using the 6-digit code from their installer. " +
      "Call only when the user sends a code. Links the person you are talking to; it cannot link anyone else.",
    parameters: LinkParams,
    async execute(_id: string, params: Static<typeof LinkParams>, signal?: AbortSignal): Promise<ToolResult> {
      if (!requester) return failure("sunshine_link_system", NO_SENDER);
      try {
        const r = await client.link(requester, params.code.trim(), signal);
        return {
          content: [
            {
              type: "text",
              text: `Linked to ${r.site.customer.name}'s system in ${r.site.city} (${r.site.siteId}). They can now ask how it's doing or switch appliances.`,
            },
          ],
          details: { ok: true, siteId: r.site.siteId },
        };
      } catch (e) {
        return apiFailure("sunshine_link_system", e);
      }
    },
  };

  const status = {
    name: "sunshine_my_system",
    label: "My solar system",
    description:
      "Live status of the user's own solar system: solar, home use, battery, grid, which appliances are on, savings today and this month. " +
      "Call when they ask how their solar, battery or savings are doing, or before switching something.",
    parameters: NoParams,
    async execute(_id: string, _params: unknown, signal?: AbortSignal): Promise<ToolResult> {
      if (!requester) return failure("sunshine_my_system", NO_SENDER);
      try {
        const s = await client.mySystem(requester, signal);
        return { content: [{ type: "text", text: systemText(s) }], details: { ok: true, system: s } };
      } catch (e) {
        return apiFailure("sunshine_my_system", e);
      }
    },
  };

  const setAppliance = {
    name: "sunshine_set_appliance",
    label: "Switch an appliance",
    description:
      "Switch one appliance on the user's own system on or off remotely (e.g. turn off the AC). " +
      "Only for the user's own linked system. If unsure which appliance they mean, ask first.",
    parameters: SetApplianceParams,
    async execute(_id: string, params: Static<typeof SetApplianceParams>, signal?: AbortSignal): Promise<ToolResult> {
      if (!requester) return failure("sunshine_set_appliance", NO_SENDER);
      try {
        const r = await client.setAppliance(requester, params.appliance, params.on, signal);
        const text = r.alreadyInState
          ? `${r.appliance} was already ${params.on ? "on" : "off"}; sent the command anyway.`
          : `${r.message} Tell the user, and offer to check the status to confirm.`;
        return { content: [{ type: "text", text }], details: { ok: true, appliance: r.appliance, on: params.on } };
      } catch (e) {
        return apiFailure("sunshine_set_appliance", e);
      }
    },
  };

  return [link, status, setAppliance];
}
