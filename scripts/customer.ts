/**
 * Manage customer sites on the API (the cards on the dashboard).
 *
 *   pnpm customer add --name "Chidi" --city abuja --kwp 2.5 --battery 8 [--payment 38900] [--cost-per-kwh 707]
 *   pnpm customer accept Q-3-ab12 --name "Chidi"     # book the site from an accepted quote
 *   pnpm customer list
 *   pnpm customer remove abuja-001
 *   pnpm customer link-code abuja-001                 # 6-digit code the customer sends the bot
 *   pnpm customer switch abuja-001 ac on              # remote-control an appliance (admin)
 *
 * Reads API_TOKEN and SUNSHINE_API_URL from the repo .env.
 */
import { parseArgs } from "node:util";

// `pnpm sim -- --site x` forwards the "--" literally; drop it so the options still parse.
const argv = process.argv.slice(2);
if (argv[0] === "--") argv.shift();

const { values, positionals } = parseArgs({
  args: argv,
  options: {
    name: { type: "string" },
    city: { type: "string" },
    kwp: { type: "string" },
    battery: { type: "string" },
    quote: { type: "string" },
    payment: { type: "string" },
    "cost-per-kwh": { type: "string" },
    api: { type: "string", default: process.env.SUNSHINE_API_URL ?? "http://localhost:8787" },
  },
  allowPositionals: true,
});

const api = values.api!.replace(/\/+$/, "");
const token = process.env.API_TOKEN && process.env.API_TOKEN !== "change-me" ? process.env.API_TOKEN : "";
const auth: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};

interface Site {
  siteId: string;
  customer: { name: string };
  city: string;
  market: string;
  kwp: number;
  batteryKwh: number;
  quoteId?: string;
  online?: boolean;
  economics: { currencySymbol: string; costPerKwhLocal: number; paymentLocal: number; expectedSavingLocal: number; source: string };
}

async function call(method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: body ? { ...auth, "content-type": "application/json" } : auth,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) {
    console.error(`${method} ${path} → ${res.status}: ${json.error ?? "request failed"}`);
    process.exit(1);
  }
  return json;
}

const describe = (s: Site) =>
  `${s.siteId.padEnd(14)} ${s.customer.name.padEnd(18)} ${`${s.city}, ${s.market}`.padEnd(16)} ` +
  `${s.kwp} kWp${s.batteryKwh ? ` + ${s.batteryKwh} kWh` : ""}${s.quoteId ? `  (${s.quoteId})` : ""}`;

function money(s: Site): string {
  const e = s.economics;
  const f = (n: number) => `${e.currencySymbol}${Math.round(n).toLocaleString("en-US")}`;
  return `       payment ${f(e.paymentLocal)}/month · expected saving ${f(e.expectedSavingLocal)}/month · solar worth ${f(e.costPerKwhLocal)}/kWh (${e.source})`;
}

function need(v: string | undefined, flag: string): string {
  if (!v) {
    console.error(`missing --${flag}`);
    process.exit(1);
  }
  return v;
}

const [cmd, arg] = positionals;
switch (cmd) {
  case "add": {
    const { site } = (await call("POST", "/sites", {
      customerName: need(values.name, "name"),
      city: need(values.city, "city"),
      kwp: Number(need(values.kwp, "kwp")),
      ...(values.battery ? { batteryKwh: Number(values.battery) } : {}),
      ...(values.quote ? { quoteId: values.quote } : {}),
      ...(values.payment ? { paymentLocal: Number(values.payment) } : {}),
      ...(values["cost-per-kwh"] ? { costPerKwhLocal: Number(values["cost-per-kwh"]) } : {}),
    })) as { site: Site };
    console.log(`added  ${describe(site)}`);
    console.log(money(site));
    console.log(`simulate it: pnpm sim -- --site ${site.siteId} --interval 2`);
    break;
  }
  case "accept": {
    const { site } = (await call("POST", `/quotes/${encodeURIComponent(need(arg, "quote id"))}/accept`, {
      customerName: need(values.name, "name"),
    })) as { site: Site };
    console.log(`booked ${describe(site)}`);
    console.log(money(site));
    break;
  }
  case "list": {
    const { sites } = (await call("GET", "/sites")) as { sites: Site[] };
    if (sites.length === 0) console.log("no customers yet");
    for (const s of sites) console.log(`${s.online ? "●" : "○"} ${describe(s)}`);
    break;
  }
  case "link-code": {
    const siteId = need(arg, "site id");
    const { code, expiresAt } = (await call("POST", `/sites/${encodeURIComponent(siteId)}/link-code`)) as {
      code: string;
      expiresAt: number;
    };
    const mins = Math.round((expiresAt - Date.now() / 1000) / 60);
    console.log(`link code for ${siteId}: ${code}  (valid ${mins} min, single use)`);
    console.log(`the customer sends it to the borrower bot, e.g. "my link code is ${code}"`);
    break;
  }
  case "switch": {
    const [, siteId, appliance, state] = positionals;
    if (!siteId || !appliance || !["on", "off"].includes(state ?? "")) {
      console.error("usage: pnpm customer switch <siteId> <appliance> on|off");
      process.exit(1);
    }
    const out = (await call("POST", `/sites/${encodeURIComponent(siteId)}/appliances`, { appliance, on: state === "on" })) as {
      message: string;
      alreadyInState: boolean;
    };
    console.log(out.alreadyInState ? `${out.message} (it already was)` : out.message);
    break;
  }
  case "remove": {
    await call("DELETE", `/sites/${encodeURIComponent(need(arg, "site id"))}`);
    console.log(`removed ${arg}`);
    break;
  }
  default:
    console.error("usage: pnpm customer add|accept|list|link-code|switch|remove …  (see scripts/customer.ts)");
    process.exit(1);
}
