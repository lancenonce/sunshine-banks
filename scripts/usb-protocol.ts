/**
 * Line protocol between the CoreS3 (USB serial) and scripts/usb-bridge.ts. Pure so tests can
 * cover it; the firmware side lives in openclaw-sunshine/companion/src/main.cpp.
 *
 *   device → laptop   @hello {"d":"cores3-ab12cd"}         until it has a site
 *                     @tel {"d":…,"pW":…,"cW":…,"gW":…,"lux":…,"flags":0,"apps":[1,1,0][,"bW":…,"soc":…]}
 *                     anything else is a log line
 *   laptop → device   {"site":{siteId,customer:{name},city,kwp,batteryKwh,loads[]}}
 *                     {"ack":<HTTP status of the telemetry post>}
 *                     {"set":{"index":3,"on":true,"name":"ac"}}   remote control from the API
 */

import { MAX_CONTROLLABLE } from "@sunshine/shared";

export type DeviceLine =
  | { kind: "hello"; deviceId: string }
  | { kind: "tel"; reading: Record<string, unknown> }
  | { kind: "log"; text: string };

export function parseDeviceLine(raw: string): DeviceLine {
  const line = raw.replace(/\r$/, "");
  const m = /^@(hello|tel) (\{.*\})$/.exec(line);
  if (m) {
    try {
      const body = JSON.parse(m[2]!) as Record<string, unknown>;
      if (m[1] === "hello" && typeof body.d === "string") return { kind: "hello", deviceId: body.d };
      if (m[1] === "tel" && typeof body.d === "string") return { kind: "tel", reading: body };
    } catch {
      // fall through: a garbled line is just logged
    }
  }
  return { kind: "log", text: line };
}

export interface BridgeSite {
  siteId: string;
  customer: { name: string };
  city: string;
  kwp: number;
  batteryKwh: number;
  loads?: Array<{ name: string; watts: number; count?: number }>;
}

/** The site line sent down to the device: only what the firmware reads, kept short. */
export function siteLine(site: BridgeSite): string {
  const loads = (site.loads ?? []).slice(0, MAX_CONTROLLABLE).map((l) => ({ name: l.name, watts: l.watts, count: l.count ?? 1 }));
  return `${JSON.stringify({
    site: {
      siteId: site.siteId,
      customer: { name: site.customer.name.slice(0, 38) },
      city: site.city.slice(0, 30),
      kwp: site.kwp,
      batteryKwh: site.batteryKwh,
      loads,
    },
  })}\n`;
}

/** A device reading → the API's telemetry body: add the site and the laptop's clock. */
export function telemetryBody(reading: Record<string, unknown>, siteId: string, nowSec: number): Record<string, unknown> {
  return { ...reading, siteId, t: Math.floor(nowSec) };
}

/** A remote-control command from the API (returned with each telemetry post). */
export interface DeviceCommand {
  type: string;
  index: number;
  name: string;
  on: boolean;
}

/** Commands → lines for the device; anything that isn't a well-formed appliance switch is dropped. */
export function commandLines(commands: unknown): string[] {
  if (!Array.isArray(commands)) return [];
  return commands
    .filter(
      (c): c is DeviceCommand =>
        !!c && c.type === "appliance" && Number.isInteger(c.index) && c.index >= 0 && c.index < MAX_CONTROLLABLE && typeof c.on === "boolean",
    )
    .map((c) => `${JSON.stringify({ set: { index: c.index, on: c.on, name: String(c.name ?? "").slice(0, 23) } })}\n`);
}

export const ackLine = (status: number): string => `${JSON.stringify({ ack: status })}\n`;
