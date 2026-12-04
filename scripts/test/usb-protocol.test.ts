import { describe, expect, it } from "vitest";
import { ackLine, commandLines, parseDeviceLine, siteLine, telemetryBody } from "../usb-protocol.js";

describe("CoreS3 ↔ laptop USB line protocol", () => {
  it("parses hello, telemetry and log lines", () => {
    expect(parseDeviceLine('@hello {"d":"cores3-ab12cd"}\r')).toEqual({ kind: "hello", deviceId: "cores3-ab12cd" });
    const tel = parseDeviceLine('@tel {"d":"cores3-ab12cd","pW":1912,"cW":380,"gW":0,"lux":18000,"flags":0,"bW":1532,"soc":50.4}');
    expect(tel).toMatchObject({ kind: "tel", reading: { pW: 1912, soc: 50.4 } });
    expect(parseDeviceLine("[sunshine] cores3-ab12cd DLight ok")).toEqual({ kind: "log", text: "[sunshine] cores3-ab12cd DLight ok" });
    expect(parseDeviceLine("@tel {broken").kind).toBe("log");
    expect(parseDeviceLine('@tel {"pW":1}').kind).toBe("log"); // no device id
  });

  it("sends the device only what the firmware reads, at most 5 appliances", () => {
    const line = siteLine({
      siteId: "abuja-001",
      customer: { name: "Aton" },
      city: "Abuja",
      kwp: 2.5,
      batteryKwh: 8,
      loads: Array.from({ length: 7 }, (_, i) => ({ name: `load${i}`, watts: 10 * (i + 1), daytimeShare: 0.5 })) as never,
    });
    expect(line.endsWith("\n")).toBe(true);
    const { site } = JSON.parse(line);
    expect(site).toMatchObject({ siteId: "abuja-001", customer: { name: "Aton" }, kwp: 2.5, batteryKwh: 8 });
    expect(site.loads).toHaveLength(5);
    expect(site.loads[0]).toEqual({ name: "load0", watts: 10, count: 1 });
    expect(line.length).toBeLessThan(2048); // the firmware's line buffer
  });

  it("adds the site and the laptop clock before posting, and acks with the status", () => {
    expect(telemetryBody({ d: "cores3-1", pW: 5 }, "abuja-001", 1_796_394_600.7)).toEqual({ d: "cores3-1", pW: 5, siteId: "abuja-001", t: 1_796_394_600 });
    expect(ackLine(200)).toBe('{"ack":200}\n');
  });

  it("forwards only well-formed appliance switches to the device", () => {
    const lines = commandLines([
      { id: "C-1", type: "appliance", index: 3, name: "ac", on: true, createdAt: 1 },
      { type: "appliance", index: 9, name: "too far", on: true }, // beyond the 5 button slots
      { type: "reboot", index: 0, on: true }, // not a thing
      { type: "appliance", index: 1, name: "fans", on: "yes" }, // not a boolean
      null,
    ]);
    expect(lines).toEqual(['{"set":{"index":3,"on":true,"name":"ac"}}\n']);
    expect(commandLines(undefined)).toEqual([]);
  });
});
