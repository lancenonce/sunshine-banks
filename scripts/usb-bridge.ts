/**
 * USB bridge: lets the CoreS3 report without Wi-Fi. Reads the device's telemetry lines from
 * its USB serial port and posts them to sunshine-api; sends the customer's site down to it.
 *
 *   pnpm usb-bridge -- --site abuja-001 [--port /dev/cu.usbmodem1101] [--api http://localhost:8787]
 *
 * Only one program can hold the serial port: close `pio device monitor` first. Device log
 * lines are printed here instead.
 */
import { execFileSync } from "node:child_process";
import { closeSync, createReadStream, openSync, readdirSync, writeSync } from "node:fs";
import { platform } from "node:os";
import { parseArgs } from "node:util";
import { hasNoPanel } from "@sunshine/shared";
import { ackLine, commandLines, parseDeviceLine, siteLine, telemetryBody, type BridgeSite } from "./usb-protocol.js";

// `pnpm usb-bridge -- --site x` forwards the "--" literally; drop it so the options still parse.
const argv = process.argv.slice(2);
if (argv[0] === "--") argv.shift();

const { values } = parseArgs({
  args: argv,
  options: {
    site: { type: "string" },
    port: { type: "string" },
    api: { type: "string", default: process.env.SUNSHINE_API_URL ?? "http://localhost:8787" },
  },
});
const api = values.api!.replace(/\/+$/, "");

function findPort(): string | undefined {
  // macOS: /dev/cu.usbmodem*; Linux: /dev/ttyACM*.
  const names = readdirSync("/dev").filter((n) => /^cu\.usbmodem|^ttyACM/.test(n));
  return names.length ? `/dev/${names.sort()[0]}` : undefined;
}

// 1. The customer site this device will play.
const { sites } = (await (await fetch(`${api}/sites`)).json()) as { sites: BridgeSite[] };
const site = sites.find((s) => s.siteId === values.site);
if (!site) {
  const known = sites.map((s) => `${s.siteId} (${s.customer.name})`).join(", ") || "none yet; add one with `pnpm customer add`";
  console.error(`${values.site ? `unknown site ${values.site}` : "pass --site"}; customer sites: ${known}`);
  process.exit(1);
}

// 2. The serial port: raw mode, no echo. USB CDC ignores the baud rate, but set one anyway.
const port = values.port ?? findPort();
if (!port) {
  console.error("No CoreS3 found on USB (looked for /dev/cu.usbmodem*). Plug it in, or pass --port.");
  process.exit(1);
}
try {
  execFileSync("stty", [platform() === "darwin" ? "-f" : "-F", port, "115200", "raw", "-echo"], { stdio: "ignore" });
} catch {
  console.error(`Couldn't configure ${port}. Is \`pio device monitor\` still holding it? Close it and retry.`);
  process.exit(1);
}
const fd = openSync(port, "r+");
const send = (s: string) => writeSync(fd, s);

console.log(`usb-bridge ${port} ↔ ${api}  site ${site.siteId} (${site.customer.name}, ${site.kwp} kWp)`);
console.log("waiting for the device… (Ctrl+C to quit)");

const stats = { sent: 0, failed: 0, device: "" };
let sentSite = false;
let panelMissing = false;

async function forward(reading: Record<string, unknown>): Promise<void> {
  let status = 0;
  try {
    const res = await fetch(`${api}/telemetry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(telemetryBody(reading, site!.siteId, Date.now() / 1000)),
      signal: AbortSignal.timeout(3000),
    });
    status = res.status;
    if (!res.ok) console.log(`\nAPI ${res.status}: ${await res.text()}`);
    else {
      // Remote-control commands ride back on the telemetry response: pass them to the device.
      const { commands } = (await res.json()) as { commands?: unknown };
      for (const line of commandLines(commands)) {
        send(line);
        const { set } = JSON.parse(line) as { set: { name: string; on: boolean } };
        console.log(`\nremote: ${set.name} ${set.on ? "on" : "off"} → device`);
      }
    }
  } catch (e) {
    console.log(`\nAPI unreachable: ${(e as Error).message}`);
  }
  status === 200 ? stats.sent++ : stats.failed++;
  send(ackLine(status));
  const soc = typeof reading.soc === "number" ? `  batt ${reading.soc}%` : "";
  const noPanel = hasNoPanel(Number(reading.flags));
  if (noPanel !== panelMissing) {
    panelMissing = noPanel;
    console.log(
      noPanel
        ? "\n⚠ No solar panel connected: plug the DLight into Port A on the CoreS3. Solar reads 0 until then."
        : "\n✓ Solar panel connected",
    );
  }
  process.stdout.write(
    `\r${stats.device} PV ${noPanel ? "  ---" : String(reading.pW).padStart(5)} W  load ${String(reading.cW).padStart(5)} W  ` +
      `grid ${String(reading.gW).padStart(6)} W${soc}  ${noPanel ? "NO PANEL" : `lux ${reading.lux}`}  sent ${stats.sent} failed ${stats.failed}   `,
  );
}

let buf = "";
const stream = createReadStream("", { fd, autoClose: false, encoding: "utf8" });
stream.on("data", (chunk: string | Buffer) => {
  buf += chunk.toString();
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    const line = parseDeviceLine(raw);
    if (line.kind === "hello") {
      stats.device = line.deviceId;
      if (!sentSite) console.log(`device ${line.deviceId} connected; sending site ${site.siteId}`);
      send(siteLine(site));
      sentSite = true;
    } else if (line.kind === "tel") {
      stats.device = String(line.reading.d);
      void forward(line.reading);
    } else if (line.text.trim()) {
      console.log(`\n[device] ${line.text}`);
    }
  }
});
stream.on("error", (e) => {
  console.error(`\nserial error: ${e.message} (unplugged?)`);
  process.exit(1);
});

// A device that already has its site (bridge restarted) won't say hello: send it anyway.
send(siteLine(site));

process.on("SIGINT", () => {
  try {
    closeSync(fd);
  } catch {
    // already closed
  }
  console.log("\nbye");
  process.exit(0);
});
