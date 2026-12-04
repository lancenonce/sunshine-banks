/**
 * Device simulator: stands in for the CoreS3 Lite (spec §11) so the API and dashboard can be
 * built and demoed without hardware. Posts §10.2 telemetry; step 3.9 adds signed statements.
 *
 *   pnpm --filter @sunshine/scripts sim -- --site abuja-001 --interval 2
 *
 * The site must be a registered customer (`pnpm customer list`); the virtual array size
 * is that customer's financed kWp.
 *
 * Keys (when run in a terminal): s = sun up, d = sun down, c = cloud on/off, f/t/a/n = toggle
 * fridge, TV, AC, fans, q = quit.
 */
import { parseArgs } from "node:util";
import { gridWatts, irradianceFromLux, loadWatts, pvWatts, SIM_APPLIANCES, type SimAppliance } from "./sim-model.js";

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
const { sites } = (await (await fetch(`${api}/sites`)).json()) as { sites: Array<{ siteId: string; kwp: number; customer: { name: string } }> };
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

const state = {
  lux: Number(values.lux),
  cloud: false,
  on: new Set<SimAppliance>(["fridge", "fans", "tv"]),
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
  const cW = loadWatts(state.on);
  const body = {
    d: deviceId,
    siteId: values.site,
    t: Math.floor(Date.now() / 1000),
    pW,
    cW,
    gW: gridWatts(cW, pW),
    v: 230,
    lux: Math.round(lux),
    flags: 0,
  };
  try {
    const res = await fetch(`${api}/telemetry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    const { today } = (await res.json()) as { today: { whProduced: number; whConsumed: number } };
    state.sent++;
    const loads = [...state.on].join(",") || "none";
    process.stdout.write(
      `\r${values.site} PV ${String(pW).padStart(5)} W  load ${String(cW).padStart(4)} W  grid ${String(body.gW).padStart(6)} W  ` +
        `${state.cloud ? "☁️ " : "☀️ "} [${loads}]  today ${(today.whProduced / 1000).toFixed(3)} kWh made  sent ${state.sent}   `,
    );
  } catch (e) {
    state.failed++;
    process.stdout.write(`\rPOST ${api}/telemetry failed (${(e as Error).message}); retrying…        `);
  }
}

const KEYS: Record<string, SimAppliance> = { f: "fridge", t: "tv", a: "ac", n: "fans" };
if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (k: string) => {
    if (k === "q" || k === "\u0003") process.exit(0);
    if (k === "s") state.lux = luxFull;
    if (k === "d") state.lux = luxFull * 0.05;
    if (k === "c") state.cloud = !state.cloud;
    const a = KEYS[k];
    if (a) state.on.has(a) ? state.on.delete(a) : state.on.add(a);
    void tick();
  });
}

console.log(
  `device-sim ${deviceId} → ${api}  site ${values.site} (${site.customer.name}, ${kwp} kWp virtual)  every ${intervalMs / 1000}s\n` +
    `keys: s sun up · d sun down · c cloud · ${Object.entries(KEYS).map(([k, a]) => `${k} ${a} (${SIM_APPLIANCES[a]} W)`).join(" · ")} · q quit`,
);
void tick();
setInterval(() => void tick(), intervalMs);
