/**
 * Manage customer sites on the API (the cards on the dashboard).
 *
 *   pnpm customer add --name "Chidi" --city abuja --kwp 2.5 --battery 8 [--payment 38900] [--cost-per-kwh 707]
 *   pnpm customer accept Q-mi8x2k-ab12 --name "Chidi"     # book the site from an accepted quote
 *   pnpm customer list
 *   pnpm customer remove abuja-001
 *   pnpm customer link-code abuja-001                 # 6-digit code the customer sends the bot
 *   pnpm customer switch abuja-001 ac on              # remote-control an appliance (admin)
 *   pnpm customer agreement abuja-001                 # the loan: this month's due, history, rate
 *   pnpm customer pool                                # pool report: projected/realised yield
 *   pnpm customer approvals                           # quote acceptances waiting for the admin group
 *   pnpm customer approve AP-mx1-ab12 [reject]        # decide one from the laptop (fallback for the group buttons)
 *   pnpm customer demo                                # demo controls: current weather / FX overrides
 *   pnpm customer demo weather 0.7 [site] [--month]   # cloudy (0.3–1.6, 1 = typical); all sites until reset
 *   pnpm customer demo fx NG -25                      # the naira loses 25% of its value
 *   pnpm customer demo reset                          # back to typical weather and market FX
 *   pnpm customer demo new-loan abuja-001             # a fresh loan for a site (60 s months finish loans fast)
 *   pnpm customer chain                               # test chain: pool value, loans
 *   pnpm customer pay 1 [amount] [--from 5]           # borrower wallet (Anvil #5) pays loan #1: the deposit, else one instalment
 *   pnpm customer invest 10000                        # investor wallet (Anvil #3) deposits into the pool (after the bot's Allocate)
 *
 * Reads API_TOKEN and SUNSHINE_API_URL from the repo .env.
 */
import { parseArgs } from "node:util";

// `pnpm sim -- --site x` forwards the "--" literally; drop it so the options still parse.
// Negative numbers ("demo fx NG -25") would parse as flags: carry them as "neg:25".
const argv = process.argv.slice(2).map((a) => (/^-\d+(\.\d+)?%?$/.test(a) ? `neg:${a.slice(1)}` : a));
if (argv[0] === "--") argv.shift();
const numArg = (a: string) => Number(a.replace(/^neg:/, "-").replace(/%$/, ""));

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
    month: { type: "boolean", default: false },
    from: { type: "string", default: "5" },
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
  case "agreement": {
    const siteId = need(arg, "site id");
    printAgreement((await call("GET", `/agreements/AG-${encodeURIComponent(siteId)}`)) as AgreementStatus);
    break;
  }
  case "pool": {
    printPool((await call("GET", "/pool/report")) as PoolReport);
    break;
  }
  case "approvals": {
    const { approvals } = (await call("GET", "/approvals")) as { approvals: Approval[] };
    if (!approvals.length) console.log("no acceptances yet");
    for (const a of approvals) console.log(`${a.approvalId}  ${a.status.padEnd(8)}  ${a.quoteId}  ${a.summary}${a.decidedBy ? `  (by ${a.decidedBy})` : ""}`);
    break;
  }
  case "approve": {
    const id = need(arg, "approval id (AP-…)");
    const chatId = process.env.TG_ADMIN_CHAT_ID;
    if (!chatId) {
      console.error("TG_ADMIN_CHAT_ID isn't set in .env: approvals need the admin group configured");
      process.exit(1);
    }
    const decision = positionals[2] === "reject" ? "reject" : "approve";
    // Acts as the admin group: anyone holding the API token is the operator.
    const a = (await call("POST", `/approvals/${encodeURIComponent(id)}/decide`, { decision, chatId, senderId: "cli_operator" })) as Approval;
    console.log(`${a.approvalId} ${a.status} · customer notified in Telegram`);
    break;
  }
  case "demo": {
    const [, , a1, a2] = positionals;
    if (!arg || arg === "status") printDemo((await call("GET", "/demo")) as DemoStatus);
    else if (arg === "weather") {
      const W = numArg(need(a1, "W, e.g. 0.7"));
      const r = (await call("POST", "/demo/weather", { W, ...(a2 && { siteId: a2 }), scope: values.month ? "month" : "until-reset" })) as { sites: string[]; effect: DemoEffect[] };
      console.log(`weather W = ${W} (${W < 0.95 ? "cloudier" : W > 1.05 ? "sunnier" : "typical"}) for ${r.sites.join(", ")} ${values.month ? "this month" : "until reset"}`);
      printEffect(r.effect);
    } else if (arg === "fx") {
      const market = need(a1, "market, e.g. NG");
      const pct = numArg(need(a2, "currency change in %, e.g. -25"));
      const r = (await call("POST", "/demo/fx", { market, currencyChange: pct / 100 })) as { base: number; now: number; effect: DemoEffect[] };
      console.log(`${market} currency ${pct > 0 ? "+" : ""}${pct}%: ${r.base.toLocaleString("en-US")} → ${r.now.toLocaleString("en-US")} per USD`);
      printEffect(r.effect);
    } else if (arg === "new-loan") {
      const siteId = need(a1, "site id");
      const r = (await call("POST", "/demo/new-loan", { siteId })) as { agreementId: string; tenorMonths: number; installmentUsd: number; apr: number; startsInSec: number };
      console.log(`${r.agreementId}: fresh ${r.tenorMonths}-month loan at ${(r.apr * 100).toFixed(2)}%, instalment ${usd(r.installmentUsd)}, month 1 starts in ${r.startsInSec}s`);
    } else if (arg === "reset") {
      await call("POST", "/demo/reset");
      console.log("demo reset: typical weather, market FX");
    } else {
      console.error("usage: pnpm customer demo [status|weather <W> [site] [--month]|fx <market> <pct>|new-loan <site>|reset]");
      process.exit(1);
    }
    break;
  }
  case "chain": {
    await (await import("./chain-cli.js")).status();
    break;
  }
  case "balances": {
    await (await import("./chain-cli.js")).balances();
    break;
  }
  case "pay": {
    const [, , amount] = positionals;
    await (await import("./chain-cli.js")).pay(Number(need(arg, "loan number")), amount !== undefined ? Number(amount) : undefined, Number(values.from));
    break;
  }
  case "invest": {
    await (await import("./chain-cli.js")).invest(Number(need(arg, "amount in USD")));
    break;
  }
  default:
    console.error("usage: pnpm customer add|accept|list|link-code|switch|agreement|pool|demo|chain|pay|invest|remove …  (see scripts/customer.ts)");
    process.exit(1);
}

// ---- agreement and pool printing -------------------------------------------------------

interface Perf { W: number; wSource: string; sunIndex: number | null; coverage: number; pr: number | null; scr: number | null }
interface Due { dueUsd: number; weatherBalanceAfterUsd: number; rule: string }
interface Fx { dueLocal: number; capped: boolean; rule: string }
interface Month { k: number; performance: Perf; flexSuspended: boolean; maintenanceTicket: boolean; due: Due; fx: Fx; ratchet?: { summary: string } }
interface AgreementStatus {
  agreement: { agreementId: string; customerName: string; currencySymbol: string; source: string; principalUsd: number; apr: number; tenorMonths: number; installmentUsd: number };
  state: { status: string; monthsClosed: number; outstandingUsd: number; apr: number; installmentUsd: number; weatherBalanceUsd: number; fxReserveUsd: number; maintenanceTickets: number[] };
  current: null | { k: number; phase: string; startsInSec?: number; endsInSec?: number; performance?: Perf | null; projectedDue?: Due | null; projectedFx?: Fx | null };
  history: Month[];
}
interface PoolReport {
  loans: { active: number; complete: number };
  principalOutstandingUsd: number;
  weatherBalanceUsd: number;
  weatherDragMonths: number;
  fxReserveUsd: number;
  maintenanceTickets: number;
  sitesOnline: number;
  historyEpochs: number;
  yield: { label: string; projected: { projected: number; assumptions: string[] }; realised: { value: number | null } };
}

// Function declarations (hoisted): the command switch above runs before later consts exist.
function usd(n: number) {
  return `$${n.toFixed(2)}`;
}
function pct(n: number | null) {
  return n === null ? "–" : `${(n * 100).toFixed(0)}%`;
}
function perfText(p: Perf) {
  return `W ${p.W.toFixed(2)} · PR ${p.pr ?? "–"} · self-use ${pct(p.scr)} · meter ${pct(p.coverage)}`;
}

function printAgreement(s: AgreementStatus) {
  const { agreement: t, state: st } = s;
  const local = (n: number) => `${t.currencySymbol}${Math.round(n).toLocaleString("en-US")}`;
  console.log(`${t.agreementId}  ${t.customerName}  (${t.source})  ${st.status}`);
  console.log(
    `  principal ${usd(t.principalUsd)} over ${t.tenorMonths} months · rate ${(st.apr * 100).toFixed(2)}%` +
      `${st.apr !== t.apr ? ` (quoted ${(t.apr * 100).toFixed(2)}%)` : ""} · instalment ${usd(st.installmentUsd)}`,
  );
  console.log(
    `  month ${st.monthsClosed}/${t.tenorMonths} closed · outstanding ${usd(st.outstandingUsd)} · weather balance ${usd(st.weatherBalanceUsd)}` +
      ` · FX reserve ${usd(st.fxReserveUsd)}${st.maintenanceTickets.length ? ` · maintenance tickets: months ${st.maintenanceTickets.join(", ")}` : ""}`,
  );
  const c = s.current;
  if (c?.phase === "not-started") console.log(`  month 1 starts in ${c.startsInSec}s`);
  else if (c) {
    console.log(`  now: month ${c.k} (${c.phase}), ends in ${c.endsInSec}s${c.performance ? ` · ${perfText(c.performance)}` : ""}`);
    if (c.projectedDue && c.projectedFx) console.log(`       due so far ${usd(c.projectedDue.dueUsd)} = ${local(c.projectedFx.dueLocal)} · ${c.projectedDue.rule}`);
  }
  if (s.history.length) console.log("  recent months:");
  for (const m of s.history.slice(-6)) {
    const flags = [m.flexSuspended ? "meter silent: flex off" : "", m.maintenanceTicket ? "MAINTENANCE TICKET" : "", m.fx.capped ? "FX capped" : ""].filter(Boolean);
    console.log(`   ${String(m.k).padStart(3)}  due ${usd(m.due.dueUsd).padStart(9)} = ${local(m.fx.dueLocal).padStart(10)}  ${perfText(m.performance)}${flags.length ? `  [${flags.join(", ")}]` : ""}`);
    console.log(`        ${m.due.rule}`);
    if (m.ratchet) console.log(`        rate review: ${m.ratchet.summary}`);
  }
}

function printPool(r: PoolReport) {
  const y = r.yield;
  const shown = y.label === "realised" && y.realised.value !== null ? y.realised.value : y.projected.projected;
  console.log(`Pool: ${r.loans.active} active loans (${r.loans.complete} complete) · ${r.sitesOnline} sites online · ${r.historyEpochs} months of history`);
  console.log(`  senior yield ${(shown * 100).toFixed(2)}% (${y.label})${y.label === "realised" ? ` · projected ${(y.projected.projected * 100).toFixed(2)}%` : ""}`);
  for (const a of y.projected.assumptions) console.log(`    · ${a}`);
  console.log(
    `  outstanding ${usd(r.principalOutstandingUsd)} · weather balance ${usd(r.weatherBalanceUsd)} (${r.weatherDragMonths} months of instalments)` +
      ` · FX reserve ${usd(r.fxReserveUsd)} · maintenance tickets ${r.maintenanceTickets}`,
  );
}

// ---- demo controls ---------------------------------------------------------------------

interface Approval { approvalId: string; status: string; quoteId: string; summary: string; decidedBy?: string }
interface DemoEffect { siteId: string; agreementId: string; month: number | null; phase: string; installmentUsd: number; projectedDueUsd: number | null; projectedDueLocal: number | null; rule: string | null; fxRule: string | null }
interface DemoStatus {
  epoch: { index: number; seconds: number; endsInSec: number };
  weather: Array<{ siteId: string; epoch: number | "*"; W: number }>;
  fx: Record<string, { base: number; now: number; currencyChange: number; demo: boolean }>;
}

function printEffect(effect: DemoEffect[]) {
  for (const e of effect) {
    if (e.projectedDueUsd === null) {
      console.log(`  ${e.agreementId}: ${e.phase === "not-started" ? "starts next month; applies from then" : e.phase}`);
      continue;
    }
    const pctOfI = Math.round((e.projectedDueUsd / e.installmentUsd) * 100);
    console.log(`  ${e.agreementId} month ${e.month}: due so far ${usd(e.projectedDueUsd)} (${pctOfI}% of ${usd(e.installmentUsd)})${e.projectedDueLocal !== null ? ` ≈ ${Math.round(e.projectedDueLocal).toLocaleString("en-US")} local` : ""}`);
    if (e.rule) console.log(`    ${e.rule}`);
    if (e.fxRule) console.log(`    ${e.fxRule}`);
  }
}

function printDemo(s: DemoStatus) {
  console.log(`month ${s.epoch.index} · ${s.epoch.seconds}s per month · ends in ${s.epoch.endsInSec}s`);
  console.log(s.weather.length ? s.weather.map((w) => `weather ${w.siteId}: W ${w.W} (${w.epoch === "*" ? "until reset" : `month ${w.epoch}`})`).join("\n") : "weather: typical (no overrides)");
  for (const [m, f] of Object.entries(s.fx)) console.log(`fx ${m}: ${f.now.toLocaleString("en-US")} per USD${f.demo ? ` (demo, currency ${Math.round(f.currencyChange * 100)}%)` : " (market)"}`);
}
