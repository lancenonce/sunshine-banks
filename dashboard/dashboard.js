// Sunshine Banks judges' dashboard (spec §8.3). Plain ES module, no build step.
const WINDOW_SEC = 15 * 60;
const SVG_NS = "http://www.w3.org/2000/svg";
const PAD = { top: 8, right: 44, bottom: 22, left: 44 };

// ?theme=light|dark overrides the OS setting (handy for screenshots).
const themeParam = new URLSearchParams(location.search).get("theme");
if (themeParam === "light" || themeParam === "dark") document.documentElement.dataset.theme = themeParam;

const sitesEl = document.getElementById("sites");
const connEl = document.getElementById("conn");
const template = document.getElementById("site-card");
const emptyEl = document.getElementById("empty");
/** siteId → { el, site, live, readings[] } */
const cards = new Map();

const fmtW = (w) => `${Math.round(w).toLocaleString("en-US")} W`;
const fmtKwh = (wh) => `${(wh / 1000).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} kWh`;
const fmtTime = (sec) => new Date(sec * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function setConn(state, label) {
  connEl.dataset.state = state;
  connEl.querySelector(".label").textContent = label;
}

function ensureCard(site) {
  let c = cards.get(site.siteId);
  if (c) return c;
  const el = template.content.firstElementChild.cloneNode(true);
  el.querySelector(".site-name").textContent = site.customer?.name ?? site.city;
  const country = site.market === "NG" ? "Nigeria" : "Rwanda";
  const system = site.batteryKwh > 0 ? `${site.kwp} kWp + ${site.batteryKwh} kWh battery` : `${site.kwp} kWp`;
  el.querySelector(".site-meta").textContent = `${site.city}, ${country} · ${system} · ${site.siteId}`;
  sitesEl.appendChild(el);
  emptyEl.hidden = true;
  c = { el, site, live: null, readings: [] };
  cards.set(site.siteId, c);
  attachHover(c);
  return c;
}

const money = (site, n) => `${site.economics?.currencySymbol ?? ""}${Math.round(n).toLocaleString("en-US")}`;
const fmtPowerShort = (w) => (Math.abs(w) >= 1000 ? `${(Math.abs(w) / 1000).toFixed(1)} kW` : `${Math.round(Math.abs(w))} W`);
const IDLE_W = 5;

function renderTiles(c) {
  const { el, live, site } = c;
  const last = live?.last;
  const q = (k) => el.querySelector(`[data-k="${k}"]`);
  const status = el.querySelector(".status");
  const online = !!live?.online;
  status.dataset.online = String(online);
  status.querySelector(".status-icon").textContent = online ? "●" : "○";
  status.querySelector(".status-label").textContent = online ? "Online" : last ? `Offline since ${fmtTime(last.receivedAt)}` : "No data yet";
  // No panel on the meter: say so instead of showing 0 W as if it were night.
  const noPanel = live?.panel === "missing";
  q("pv").textContent = noPanel ? "No panel" : last ? fmtW(last.pW) : "–";
  q("pv").classList.toggle("warn", noPanel);
  q("pv-sub").textContent = noPanel ? "Connect a solar panel" : "";
  q("pv-sub").classList.toggle("warn", noPanel);
  q("load").textContent = last ? fmtW(last.cW) : "–";

  q("battery-tile").hidden = !(site.batteryKwh > 0);
  if (last?.soc != null) {
    q("soc").textContent = `${Math.round(last.soc)}%`;
    const bW = last.bW ?? 0;
    q("batt-sub").textContent = bW > IDLE_W ? `charging ${fmtPowerShort(bW)}` : bW < -IDLE_W ? `powering home ${fmtPowerShort(bW)}` : "idle";
  }
  if (last) {
    q("grid").textContent = fmtW(Math.abs(last.gW));
    q("grid-sub").textContent = last.gW > IDLE_W ? "importing" : last.gW < -IDLE_W ? "exporting" : "not used";
  }
  if (live) {
    q("saved").textContent = money(site, live.today.savedLocal);
    q("saved-sub").textContent = `${fmtKwh(live.today.whFromSolar)} at ${money(site, site.economics.costPerKwhLocal)}/kWh, real clock`;
    q("made").textContent = fmtKwh(live.today.whProduced);
    q("made-sub").textContent = live.today.solarShare == null ? "" : `${Math.round(live.today.solarShare * 100)}% of home use`;
  }
  renderMonth(c);
}

/** The billing month (60 s in the demo): savings accrued with the sun vs the payment. */
function renderMonth(c) {
  const { el, live, site } = c;
  const q = (k) => el.querySelector(`[data-k="${k}"]`);
  const m = live?.month;
  if (!m) return;
  const len = m.endsAt - m.startsAt;
  const first = Math.floor(Date.parse(site.createdAt) / 1000 / len);
  q("m-title").textContent = `Month ${m.index - first + 1}`;
  const left = Math.max(0, Math.ceil(m.endsAt - Date.now() / 1000));
  q("m-clock").textContent = len < 3600 ? `${left}s left of ${len}s (demo month)` : `${Math.ceil(left / 86400)} days left`;

  const scale = Math.max(m.expectedSavingLocal, m.paymentLocal) * 1.1 || 1;
  el.querySelector(".meter-fill").style.width = `${Math.min(100, (m.savedLocal / scale) * 100)}%`;
  el.querySelector(".meter-target").style.left = `${(m.paymentLocal / scale) * 100}%`;
  const meter = el.querySelector(".meter");
  meter.setAttribute("aria-valuemax", String(Math.round(scale)));
  meter.setAttribute("aria-valuenow", String(Math.round(m.savedLocal)));

  const line = q("m-line");
  line.replaceChildren();
  line.append(`Saved ${money(site, m.savedLocal)} of ${money(site, m.paymentLocal)} payment`);
  if (m.savedLocal >= m.paymentLocal) {
    const ok = document.createElement("span");
    ok.className = "ok";
    ok.textContent = " ✓ covered";
    line.append(ok);
  }
  line.append(m.sunIndex == null ? " · waiting for device data" : ` · sun ${Math.round(m.sunIndex * 100)}% of normal`);
  // Weather index W sets the payment (satellite, not the meter). Flag demo values clearly.
  const p = live.performance;
  if (p) {
    const w = document.createElement("span");
    const demo = p.wSource.startsWith("demo");
    const kind = p.W < 0.95 ? "cloudy, payment flexes down" : p.W > 1.05 ? "sunny, repays weather balance" : "typical";
    w.textContent = ` · weather W ${p.W.toFixed(2)} (${kind}${demo ? ", demo" : ""})`;
    w.title = p.wSource;
    if (demo) w.className = "demo";
    line.append(w);
  }

  const lm = live.lastMonth;
  const lastEl = q("m-last");
  lastEl.replaceChildren();
  if (lm && lm.coverage < 0.5) {
    lastEl.textContent = `Last month: device reported ${Math.round(lm.coverage * 100)}% of the month, too little to judge (sun ${lm.sunIndex == null ? "–" : `${Math.round(lm.sunIndex * 100)}%`} while online)`;
  } else if (lm) {
    const covered = lm.savedLocal >= lm.paymentLocal;
    lastEl.append(`Last month: saved ${money(site, lm.savedLocal)} vs ${money(site, lm.paymentLocal)} payment `);
    const tag = document.createElement("span");
    tag.className = covered ? "ok" : "short";
    tag.textContent = covered ? "✓ paid for itself" : `✗ ${money(site, lm.paymentLocal - lm.savedLocal)} short`;
    lastEl.append(tag);
    if (lm.sunIndex != null) lastEl.append(` · sun ${Math.round(lm.sunIndex * 100)}%`);
  } else {
    lastEl.textContent = `Expected in a normal month: save ${money(site, m.expectedSavingLocal)}, pay ${money(site, m.paymentLocal)}`;
  }
}

function windowed(c) {
  const cutoff = Date.now() / 1000 - WINDOW_SEC;
  c.readings = c.readings.filter((r) => r.receivedAt >= cutoff);
  return c.readings;
}

/** Round-number y scale: a 1/2/5 step with at most 5 intervals (e.g. 0, 500 … 2,000). */
function niceScale(v) {
  if (v <= 0) return { max: 100, step: 25 };
  const p = 10 ** Math.floor(Math.log10(v / 5));
  for (const m of [1, 2, 5, 10, 20]) {
    const step = m * p;
    if (Math.ceil(v / step) <= 5) return { max: Math.ceil(v / step) * step, step };
  }
  return { max: 50 * p, step: 10 * p };
}

function el(name, attrs = {}, text) {
  const n = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  if (text !== undefined) n.textContent = text;
  return n;
}

function scales(c, svg) {
  const w = svg.clientWidth || 600;
  const h = svg.clientHeight || 200;
  const now = Date.now() / 1000;
  const x0 = now - WINDOW_SEC;
  const { max, step } = niceScale(Math.max(1, ...c.readings.map((r) => Math.max(r.pW, r.cW))) * 1.05);
  return {
    w, h, max, step, x0, now,
    x: (t) => PAD.left + ((t - x0) / WINDOW_SEC) * (w - PAD.left - PAD.right),
    y: (v) => h - PAD.bottom - (Math.max(0, v) / max) * (h - PAD.top - PAD.bottom),
  };
}

function renderChart(c) {
  const svg = c.el.querySelector(".svg");
  const rs = windowed(c);
  const s = scales(c, svg);
  svg.replaceChildren();
  svg.setAttribute("viewBox", `0 0 ${s.w} ${s.h}`);

  for (let i = 0; i * s.step <= s.max; i++) {
    const v = i * s.step;
    const y = s.y(v);
    svg.appendChild(el("line", { class: i === 0 ? "baseline" : "gridline", x1: PAD.left, x2: s.w - PAD.right, y1: y, y2: y }));
    svg.appendChild(el("text", { class: "tick", x: PAD.left - 6, y: y + 4, "text-anchor": "end" }, v >= 1000 ? `${v / 1000}k` : String(v)));
  }
  for (const minsAgo of [15, 10, 5, 0]) {
    const t = s.now - minsAgo * 60;
    const anchor = minsAgo === 15 ? "start" : minsAgo === 0 ? "end" : "middle";
    svg.appendChild(el("text", { class: "tick", x: s.x(t), y: s.h - 6, "text-anchor": anchor }, minsAgo === 0 ? "now" : `−${minsAgo} min`));
  }

  if (rs.length < 2) {
    svg.appendChild(el("text", { class: "empty", x: s.w / 2, y: s.h / 2, "text-anchor": "middle" }, rs.length ? "Waiting for more readings…" : "No readings in the last 15 minutes"));
    renderTable(c);
    return;
  }

  // Break lines across gaps longer than 60 s so offline periods read as gaps, not slopes.
  const path = (key) => {
    let d = "";
    let prev = null;
    for (const r of rs) {
      const cmd = !prev || r.receivedAt - prev.receivedAt > 60 ? "M" : "L";
      d += `${cmd}${s.x(r.receivedAt).toFixed(1)},${s.y(r[key]).toFixed(1)}`;
      prev = r;
    }
    return d;
  };
  svg.appendChild(el("path", { class: "line s2", d: path("cW") }));
  svg.appendChild(el("path", { class: "line s1", d: path("pW") }));

  // Direct labels at the line ends, nudged apart if they would collide.
  const last = rs[rs.length - 1];
  let yPv = s.y(last.pW) + 4;
  let yLoad = s.y(last.cW) + 4;
  if (Math.abs(yPv - yLoad) < 12) {
    if (last.pW >= last.cW) { yPv -= 6; yLoad += 6; } else { yPv += 6; yLoad -= 6; }
  }
  const xEnd = s.x(last.receivedAt) + 6;
  svg.appendChild(el("text", { class: "end-label", x: xEnd, y: yPv }, "Solar"));
  svg.appendChild(el("text", { class: "end-label", x: xEnd, y: yLoad }, "Load"));

  c.scales = s;
  renderTable(c);
}

function renderTable(c) {
  const tbody = c.el.querySelector("tbody");
  const rows = c.readings.slice(-20).reverse().map((r) => {
    const tr = document.createElement("tr");
    for (const v of [fmtTime(r.receivedAt), r.pW, r.cW, r.gW]) {
      const td = document.createElement("td");
      td.textContent = typeof v === "number" ? Math.round(v).toLocaleString("en-US") : v;
      tr.appendChild(td);
    }
    return tr;
  });
  tbody.replaceChildren(...rows);
}

function attachHover(c) {
  const svg = c.el.querySelector(".svg");
  const tip = c.el.querySelector(".tooltip");
  const hide = () => {
    tip.hidden = true;
    svg.querySelectorAll(".hover").forEach((n) => n.remove());
  };
  svg.addEventListener("pointerleave", hide);
  svg.addEventListener("pointermove", (ev) => {
    const s = c.scales;
    const rs = c.readings;
    if (!s || rs.length < 2) return hide();
    const rect = svg.getBoundingClientRect();
    const px = ((ev.clientX - rect.left) / rect.width) * s.w;
    let best = rs[0];
    for (const r of rs) if (Math.abs(s.x(r.receivedAt) - px) < Math.abs(s.x(best.receivedAt) - px)) best = r;
    svg.querySelectorAll(".hover").forEach((n) => n.remove());
    const x = s.x(best.receivedAt);
    svg.appendChild(el("line", { class: "crosshair hover", x1: x, x2: x, y1: PAD.top, y2: s.h - PAD.bottom }));
    svg.appendChild(el("circle", { class: "marker s2 hover", cx: x, cy: s.y(best.cW), r: 4 }));
    svg.appendChild(el("circle", { class: "marker s1 hover", cx: x, cy: s.y(best.pW), r: 4 }));
    tip.innerHTML = "";
    const time = document.createElement("div");
    time.className = "tt-time";
    time.textContent = fmtTime(best.receivedAt);
    tip.appendChild(time);
    for (const [label, cls, v] of [["Solar", "s1", best.pW], ["Load", "s2", best.cW], [best.gW < 0 ? "Export" : "Import", null, Math.abs(best.gW)]]) {
      const row = document.createElement("div");
      row.className = "tt-row";
      if (cls) {
        const sw = document.createElement("span");
        sw.className = `swatch ${cls}`;
        row.appendChild(sw);
      }
      row.append(label);
      const b = document.createElement("b");
      b.textContent = fmtW(v);
      row.appendChild(b);
      tip.appendChild(row);
    }
    tip.hidden = false;
    const left = (x / s.w) * rect.width;
    const tipW = tip.offsetWidth;
    tip.style.left = `${Math.min(Math.max(0, left + 12), rect.width - tipW)}px`;
  });
}

/** Match cards to the API's customer list: add new customers, drop removed ones. */
async function syncSites() {
  const res = await fetch("/sites");
  const { sites } = await res.json();
  const ids = new Set(sites.map((s) => s.siteId));
  for (const [id, c] of cards) {
    if (!ids.has(id)) {
      c.el.remove();
      cards.delete(id);
    }
  }
  await Promise.all(
    sites
      .filter((site) => !cards.has(site.siteId))
      .map(async (site) => {
        const c = ensureCard(site);
        const [live, recent] = await Promise.all([
          fetch(`/sites/${site.siteId}/live`).then((r) => r.json()),
          fetch(`/sites/${site.siteId}/recent`).then((r) => r.json()),
        ]);
        c.live = live;
        c.readings = recent.readings;
        renderTiles(c);
        renderChart(c);
      }),
  );
  emptyEl.hidden = cards.size > 0;
}

function connect(attempt = 0) {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  ws.addEventListener("open", () => setConn("live", "Live"));
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "snapshot") {
      for (const live of msg.sites) {
        const c = ensureCard(live.site);
        c.live = live;
        renderTiles(c);
      }
    } else if (msg.type === "telemetry") {
      const c = ensureCard(msg.live.site);
      c.live = msg.live;
      c.readings.push(msg.reading);
      renderTiles(c);
      renderChart(c);
    }
  });
  ws.addEventListener("close", () => {
    setConn("down", "Reconnecting…");
    setTimeout(() => connect(attempt + 1), Math.min(10_000, 1000 * 2 ** attempt));
  });
}

// Keep "online" and the time axis honest even when no messages arrive.
setInterval(() => {
  for (const c of cards.values()) {
    if (c.live?.last) c.live.online = Date.now() / 1000 - c.live.last.receivedAt <= 30;
    renderTiles(c);
    renderChart(c);
  }
}, 5000);
setInterval(() => syncSites().catch(() => {}), 10_000);
setInterval(() => cards.forEach(renderMonth), 1000);
window.addEventListener("resize", () => cards.forEach(renderChart));

syncSites().catch(() => setConn("down", "API unreachable"));
connect();

// ---- On chain (step 3.10): pool figures and the activity feed, from GET /chain/feed ----
const chainEl = document.getElementById("chain");
const feedEl = document.getElementById("c-feed");
const noteEl = document.getElementById("c-note");
const seen = new Set();
const fmtUsd = (n) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
const SOURCE = { loan: "Loan", guard: "Guard", pool: "Pool", decision: "Log" };

function setText(id, text) {
  document.getElementById(id).textContent = text;
}

function renderChain(f) {
  if (!f.enabled) {
    chainEl.hidden = true;
    return;
  }
  chainEl.hidden = false;
  if (!f.up) {
    noteEl.hidden = false;
    noteEl.textContent = `Chain not reachable: ${f.message ?? "start anvil and redeploy"}`;
    return;
  }
  noteEl.hidden = f.events.length > 0;
  noteEl.textContent = "Nothing on chain yet. Activity appears here when a quote is approved or an investor allocates.";
  setText("c-meta", `test chain ${f.chainId} · block ${f.block.toLocaleString("en-US")} · no real money`);
  setText("c-nav", fmtUsd(f.pool.navUsd));
  setText("c-nav-sub", `${fmtUsd(f.pool.sharesUsd)} of sSUN shares`);
  setText("c-cash", fmtUsd(f.pool.cashUsd));
  setText("c-lent", fmtUsd(f.pool.lentUsd));
  const parts = Object.entries(f.loans.byStatus).map(([s, n]) => `${n} ${s}`);
  setText("c-lent-sub", parts.length ? parts.join(" · ") : "no loans yet");
  setText("c-dec", String(f.decisions));

  const first = seen.size === 0;
  feedEl.replaceChildren(
    ...f.events.map((e) => {
      const key = `${e.tx}:${e.logIndex}`;
      const li = document.createElement("li");
      if (!first && !seen.has(key)) li.className = "new";
      seen.add(key);
      li.title = `block ${e.block} · tx ${e.tx}`;
      const t = document.createElement("span");
      t.className = "t";
      t.textContent = fmtTime(e.time);
      const src = document.createElement("span");
      src.className = "src";
      src.textContent = SOURCE[e.source] ?? e.source;
      const txt = document.createElement("span");
      txt.className = "txt";
      txt.textContent = e.text;
      li.append(t, src, txt);
      return li;
    }),
  );
}

async function pollChain() {
  try {
    renderChain(await (await fetch("/chain/feed")).json());
  } catch {
    /* API down: the connection badge already says so */
  }
}
pollChain();
setInterval(pollChain, 3000);
