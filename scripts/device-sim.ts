/**
 * Device simulator: stands in for the CoreS3 Lite (spec §11) so the API and dashboard can be
 * built and demoed without hardware. Posts §10.2 telemetry; step 3.9 adds signed statements.
 *
 *   pnpm --filter @sunshine/scripts sim -- --site abuja-001 --interval 2
 *
 * The site must be a registered customer (`pnpm customer list`); the virtual array size
 * is that customer's financed kWp.
 *
 * Keys (when run in a terminal): s = sun up, d = sun down, c = cloud on/off, q = quit, and one
 * key per appliance (the customer's quoted loads, or a generic fridge/fans/TV/AC set).
 * Sites with a battery charge it from surplus and draw it down when solar falls short.
 */
import { parseArgs } from "node:util";
import { controllableAppliances } from "@sunshine/shared";
import { irradianceFromLux, pvWatts, stepBattery } from "./sim-model.js";
import { commandLines } from "./usb-protocol.js";

// `pnpm sim -- --site x` forwards the "--" literally; drop it so the options still parse.
const argv = process.argv.slice(2);
if (argv[0] === "--") argv.shift();

const { values } = parseArgs({
  args: argv,
  options: {
    site: { type: "string" },
    api: { type: "string", default: process.env.SUNSHINE_API_URL ?? "http://localhost:8787" },
    interval: { type: "string", default: "10" },
    device: { type: "string" },
    "lux-full": { type: "string", default: "20000" },
    lux: { type: "string", default: "18000" },
  },
  allowPositionals: true,
});

const api = values.api!.replace(/\/+$/, "");
interface SimSite {
  siteId: string;
  kwp: number;
  batteryKwh: number;
  customer: { name: string };
  loads?: Array<{ name: string; watts: number; count?: number }>;
}
const { sites } = (await (await fetch(`${api}/sites`)).json()) as { sites: SimSite[] };
const site = sites.find((s) => s.siteId === values.site);
if (!site) {
  const known = sites.map((s) => `${s.siteId} (${s.customer.name})`).join(", ") || "none yet; add one with `pnpm customer add`";
  console.error(`${values.site ? `unknown site ${values.site}` : "pass --site"}; customer sites: ${known}`);
  process.exit(1);
}
const kwp = site.kwp;
const deviceId = values.device ?? `sim-${values.site}`;
const intervalMs = Math.max(1, Number(values.interval)) * 1000;
const luxFull = Number(values["lux-full"]);

// Same list and order as the API, CoreS3 and bridge (packages/shared/src/appliances.ts):
// the customer's quoted loads (first 5), else a generic home. Keys: 1–5, or f/n/t/a.
const GENERIC_KEYS: Record<string, string> = { fridge: "f", fans: "n", tv: "t", ac: "a" };
const appliances = controllableAppliances(site.loads).map((a) => ({
  ...a,
  key: site.loads?.length ? String(a.index + 1) : (GENERIC_KEYS[a.name] ?? String(a.index + 1)),
}));
const byKey = new Map(appliances.map((a) => [a.key, a]));

const state = {
  lux: Number(values.lux),
  cloud: false,
  on: new Set<string>(appliances.filter((a) => a.defaultOn).map((a) => a.key)),
  battery: { capWh: site.batteryKwh * 1000, socWh: site.batteryKwh * 1000 * 0.5 },
  lastTick: 0,
  sent: 0,
  failed: 0,
};

function currentLux(): number {
  // Small flicker so the dashboard looks alive; clouds cut light by 70%.
  const flicker = 1 + (Math.random() - 0.5) * 0.08;
  return Math.max(0, state.lux * (state.cloud ? 0.3 : 1) * flicker);
}

async function tick(): Promise<void> {
  const lux = currentLux();
  const pW = Math.round(pvWatts(kwp, irradianceFromLux(lux, luxFull)));
  const cW = [...state.on].reduce((w, k) => w + (byKey.get(k)?.watts ?? 0), 0);
  const nowMs = Date.now();
  const dtSec = state.lastTick ? (nowMs - state.lastTick) / 1000 : 0;
  state.lastTick = nowMs;
  const step = stepBattery(state.battery, pW, cW, dtSec);
  state.battery.socWh = step.socWh;
  const hasBattery = state.battery.capWh > 0;
  const body = {
    d: deviceId,
    siteId: values.site,
    t: Math.floor(nowMs / 1000),
    pW,
    cW,
    gW: Math.round(step.gW),
    ...(hasBattery ? { bW: Math.round(step.bW), soc: Math.round((step.socWh / state.battery.capWh) * 1000) / 10 } : {}),
    v: 230,
    lux: Math.round(lux),
    flags: 0,
    apps: appliances.map((a) => (state.on.has(a.key) ? 1 : 0)),
  };
  try {
    const res = await fetch(`${api}/telemetry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    const { today, commands } = (await res.json()) as { today: { whProduced: number; whConsumed: number }; commands?: unknown };
    // Remote control from the borrower bot rides back on the response.
    for (const line of commandLines(commands)) {
      const { set } = JSON.parse(line) as { set: { index: number; on: boolean } };
      const a = appliances[set.index];
      if (!a) continue;
      set.on ? state.on.add(a.key) : state.on.delete(a.key);
      process.stdout.write(`\nremote: ${a.label} ${set.on ? "on" : "off"}\n`);
    }
    state.sent++;
    const batt = hasBattery ? `batt ${String(body.soc).padStart(5)}% ${String(body.bW).padStart(6)} W  ` : "";
    process.stdout.write(
      `\r${values.site} PV ${String(pW).padStart(5)} W  load ${String(cW).padStart(5)} W  ${batt}grid ${String(body.gW).padStart(6)} W  ` +
        `${state.cloud ? "☁️ " : "☀️ "} [${state.on.size}/${appliances.length} on]  today ${(today.whProduced / 1000).toFixed(3)} kWh made  sent ${state.sent}   `,
    );
  } catch (e) {
    state.failed++;
    process.stdout.write(`\rPOST ${api}/telemetry failed (${(e as Error).message}); retrying…        `);
  }
}

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (k: string) => {
    if (k === "q" || k === "\u0003") process.exit(0);
    if (k === "s") state.lux = luxFull;
    if (k === "d") state.lux = luxFull * 0.05;
    if (k === "c") state.cloud = !state.cloud;
    if (byKey.has(k)) state.on.has(k) ? state.on.delete(k) : state.on.add(k);
    void tick();
  });
}

console.log(
  `device-sim ${deviceId} → ${api}  site ${values.site} (${site.customer.name}, ${kwp} kWp` +
    `${site.batteryKwh ? ` + ${site.batteryKwh} kWh battery` : ""})  every ${intervalMs / 1000}s\n` +
    `keys: s sun up · d sun down · c cloud · q quit\n` +
    `appliances (${site.loads?.length ? "from the customer's quote" : "generic home"}): ` +
    appliances.map((a) => `${a.key} ${a.label} (${a.watts} W)${state.on.has(a.key) ? "" : " off"}`).join(" · "),
);
void tick();
setInterval(() => void tick(), intervalMs);
