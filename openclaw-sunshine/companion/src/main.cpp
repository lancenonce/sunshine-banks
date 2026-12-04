// Sunshine Banks companion (spec §11, step 6a): the CoreS3 Lite plays a customer's solar panel
// and meter. The M5 DLight unit on Port A is the "sun": lux → simulated irradiance → PV watts
// for the customer's financed kWp. Touch buttons switch appliances; a simple battery model
// matches the laptop simulator. Live telemetry goes to sunshine-api, which feeds the dashboard.
//
// USB only, no Wi-Fi: the device prints "@tel {json}" lines over the USB cable and
// scripts/usb-bridge.ts forwards them to the API. The bridge sends the customer's site down
// as a {"site":{...}} line, acks each post with {"ack":<http status>}, and forwards remote
// control from the borrower bot as {"set":{"index":3,"on":true}}. Protocol:
// scripts/usb-protocol.ts.
//
// Step 3.9 adds the device key, signed statements, the IMU tamper flag and the Pay tab.

#include <Arduino.h>
#include <ArduinoJson.h>
#include <M5Unified.h>
#include <Preferences.h>

#include "config.h"
#include "sim_model.h"


// ---------- state ----------

struct Appliance {
  char label[24];
  int watts;
  bool on;
};

struct Site {
  bool loaded = false;
  char siteId[40] = "";
  char customer[40] = "";
  char city[32] = "";
  float kwp = 0;
  float batteryKwh = 0;
  Appliance appliances[MAX_APPLIANCES];
  int applianceCount = 0;
  bool fromQuote = false;
};

static Site site;
static bool dlightOk = false;
static uint8_t dlightAddr = 0;      // I2C address the DLight answered on (0 = none)
static char portAScan[48] = "not scanned";
static Preferences prefs;
static M5Canvas canvas(&M5.Display);

static char deviceId[24];
static float luxFull = LUX_FULL_DEFAULT;
static float lux = 0, pvW = 0, loadW = 0, gridW = 0, battW = 0;
static float socWh = 0;
static uint32_t lastSense = 0, lastPost = 0, lastDraw = 0, lastHello = 0, lastAckAt = 0;
static int lastHttp = 0;  // API status of the last telemetry post (via the bridge in USB mode)
static uint32_t sent = 0;
static char toast[48] = "";
static uint32_t toastUntil = 0;

// Button grid: 2 rows × 3, the last slot is "calibrate sun".
// 320×240 screen, 6 px margins: 3 × 98 px buttons with 6 px gaps fill 7..313.
static const int BTN_X0 = 7, BTN_Y0 = 136, BTN_W = 98, BTN_H = 46, BTN_GAP = 6;

static void showToast(const char* msg) {
  strlcpy(toast, msg, sizeof(toast));
  toastUntil = millis() + 2500;
}

// ---------- site config from the API ----------

static void setGenericAppliances() {
  const Appliance generic[] = {{"fridge", 150, true}, {"fans", 140, true}, {"tv", 90, true}, {"ac", 900, false}};
  site.applianceCount = 4;
  for (int i = 0; i < 4; i++) site.appliances[i] = generic[i];
  site.fromQuote = false;
}

/** Load a site object ({siteId, customer:{name}, city, kwp, batteryKwh, loads[]}) from the API. */
static void applySite(JsonObject s) {
  strlcpy(site.siteId, s["siteId"] | "", sizeof(site.siteId));
  strlcpy(site.customer, s["customer"]["name"] | "?", sizeof(site.customer));
  strlcpy(site.city, s["city"] | "", sizeof(site.city));
  site.kwp = s["kwp"] | 0.0f;
  site.batteryKwh = s["batteryKwh"] | 0.0f;
  JsonArray loads = s["loads"].as<JsonArray>();
  if (loads.isNull() || loads.size() == 0) {
    setGenericAppliances();
  } else {
    site.applianceCount = 0;
    site.fromQuote = true;
    for (JsonObject l : loads) {
      if (site.applianceCount >= MAX_APPLIANCES) break;
      Appliance& a = site.appliances[site.applianceCount++];
      int count = l["count"] | 1;
      const char* name = l["name"] | "load";
      if (count > 1) snprintf(a.label, sizeof(a.label), "%d %s", count, name);
      else strlcpy(a.label, name, sizeof(a.label));
      a.watts = (int)((l["watts"] | 0.0f) * count);
      a.on = true;
    }
  }
  socWh = site.batteryKwh * 1000.0f * BATTERY_START_SOC;
  site.loaded = true;
  Serial.printf("[sunshine] site %s: %s, %.2f kWp, %.1f kWh battery, %d appliances (%s)\n", site.siteId, site.customer,
                site.kwp, site.batteryKwh, site.applianceCount, site.fromQuote ? "quote" : "generic");
}

/** USB mode: read newline-terminated JSON from the bridge ({"site":{...}} or {"ack":200}). */
static void readBridge() {
  static char line[2048];
  static size_t len = 0;
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\r') continue;
    if (c != '\n') {
      if (len < sizeof(line) - 1) line[len++] = c;
      continue;
    }
    line[len] = 0;
    len = 0;
    if (line[0] != '{') continue;
    JsonDocument doc;
    if (deserializeJson(doc, line)) continue;
    if (doc["site"].is<JsonObject>()) {
      applySite(doc["site"].as<JsonObject>());
    } else if (doc["set"].is<JsonObject>()) {
      // Remote control (borrower bot → API → bridge): switch one appliance by index.
      int i = doc["set"]["index"] | -1;
      bool on = doc["set"]["on"] | false;
      if (site.loaded && i >= 0 && i < site.applianceCount) {
        site.appliances[i].on = on;
        char msg[48];
        snprintf(msg, sizeof(msg), "Remote: %s %s", site.appliances[i].label, on ? "on" : "off");
        showToast(msg);
        Serial.printf("[sunshine] %s\n", msg);
        // Re-sense and report right away (loop() senses before it posts).
        lastSense = millis() - SENSE_INTERVAL_MS;
        lastPost = 0;
      }
    } else if (doc["ack"].is<int>()) {
      lastHttp = doc["ack"].as<int>();
      lastAckAt = millis();
      if (lastHttp == 200) sent++;
    }
  }
}

// ---------- sensing + telemetry ----------

// The DLight (BH1750) is driven directly on M5Unified's Port A bus (M5.Ex_I2C), which uses the
// right pins for whichever CoreS3 variant M5Unified detects. Two bytes per read, no library.

static bool bhCommand(uint8_t addr, uint8_t cmd) {
  bool ok = M5.Ex_I2C.start(addr, false, DLIGHT_I2C_HZ) && M5.Ex_I2C.write(cmd);
  M5.Ex_I2C.stop();
  return ok;
}

static bool bhRead(uint8_t addr, float& out) {
  uint8_t b[2];
  bool ok = M5.Ex_I2C.start(addr, true, DLIGHT_I2C_HZ) && M5.Ex_I2C.read(b, 2, true);
  M5.Ex_I2C.stop();
  if (ok) out = ((b[0] << 8) | b[1]) / 1.2f;  // BH1750 high-res mode: counts / 1.2 = lux
  return ok;
}

/** Find a DLight at either address on the current pins and start continuous high-res mode. */
static bool findDlightHere() {
  for (uint8_t addr : {DLIGHT_ADDR, DLIGHT_ADDR_ALT}) {
    if (M5.Ex_I2C.scanID(addr, DLIGHT_I2C_HZ) && bhCommand(addr, 0x01 /* power on */) && bhCommand(addr, 0x10 /* continuous H-res */)) {
      dlightAddr = addr;
      return true;
    }
  }
  dlightAddr = 0;
  return false;
}

// Where a Grove cable can be: Port A (red, I2C, the right one), then B (black) and C (blue) in
// both wire orientations, so a DLight in the wrong socket still works and says where it is.
struct GrovePins {
  char port;
  int8_t sda, scl;
};
static const GrovePins GROVE[] = {{'A', DLIGHT_SDA, DLIGHT_SCL}, {'B', 9, 8}, {'B', 8, 9}, {'C', 18, 17}, {'C', 17, 18}};
static char panelPort = '-';
static int8_t portASda = DLIGHT_SDA, portAScl = DLIGHT_SCL;  // the board's own Port A pins

static void usePins(int8_t sda, int8_t scl) {
  if (M5.Ex_I2C.getSDA() == sda && M5.Ex_I2C.getSCL() == scl && M5.Ex_I2C.isEnabled()) return;
  M5.Ex_I2C.release();
  M5.Ex_I2C.begin(I2C_NUM_0, sda, scl);
}

/** Look for the DLight on every Grove port; leaves the bus on the port where it was found. */
static bool findDlight() {
  for (const GrovePins& g : GROVE) {
    int8_t sda = g.port == 'A' ? portASda : g.sda, scl = g.port == 'A' ? portAScl : g.scl;
    usePins(sda, scl);
    if (findDlightHere()) {
      panelPort = g.port;
      return true;
    }
  }
  usePins(portASda, portAScl);
  panelPort = '-';
  return false;
}

/** What's on Port A, for the log and the screen: helps tell a wiring problem from a dead unit. */
static void scanPortA() {
  usePins(portASda, portAScl);
  bool found[128] = {};
  M5.Ex_I2C.scanID(found, DLIGHT_I2C_HZ);
  int n = 0;
  portAScan[0] = 0;
  for (int a = 8; a < 120; a++) {
    if (!found[a]) continue;
    size_t len = strlen(portAScan);
    snprintf(portAScan + len, sizeof(portAScan) - len, "%s0x%02X", n++ ? " " : "", a);
  }
  if (!n) snprintf(portAScan, sizeof(portAScan), "nothing");
  Serial.printf("[sunshine] No DLight on ports A/B/C. Port A (SDA G%d, SCL G%d, 5V out %s) sees: %s\n", portASda, portAScl,
                M5.Power.getExtOutput() ? "on" : "OFF", portAScan);
}

static uint32_t lastProbe = 0, lastScanLog = 0;

/** Keep dlightOk honest: notice the panel being unplugged or plugged in while running. */
static void checkPanel(uint32_t now) {
  if (dlightOk) {
    if (!M5.Ex_I2C.scanID(dlightAddr, DLIGHT_I2C_HZ)) {
      dlightOk = false;
      Serial.println("[sunshine] DLight disconnected");
      showToast("Solar panel disconnected");
    }
  } else if (now - lastProbe >= PANEL_PROBE_MS) {
    lastProbe = now;
    if (findDlight()) {
      dlightOk = true;
      Serial.printf("[sunshine] DLight connected at 0x%02X on Port %c\n", dlightAddr, panelPort);
      showToast(panelPort == 'A' ? "Solar panel connected" : panelPort == 'B' ? "Solar panel connected (Port B)" : "Solar panel connected (Port C)");
    } else if (now - lastScanLog >= 10000) {
      lastScanLog = now;
      scanPortA();  // still missing: say what is (or isn't) on the port
    }
  }
}

static void sense(float dtSec) {
  if (dlightOk) {
    float v;
    if (bhRead(dlightAddr, v)) lux = v;
    else dlightOk = false;  // read error: treat as unplugged until the probe finds it again
  }
  // No panel, no solar: never carry an old reading forward or make one up.
  if (!dlightOk) lux = 0;
  pvW = dlightOk ? pvWatts(site.kwp, irradianceFromLux(lux, luxFull)) : 0;
  loadW = 0;
  for (int i = 0; i < site.applianceCount; i++)
    if (site.appliances[i].on) loadW += site.appliances[i].watts;
  BatteryStep step = stepBattery(site.batteryKwh * 1000.0f, socWh, pvW, loadW, dtSec);
  socWh = step.socWh;
  battW = step.bW;
  gridW = step.gW;
}

static void sendTelemetry() {
  char body[320];
  int n = snprintf(body, sizeof(body), "{\"d\":\"%s\",\"pW\":%d,\"cW\":%d,\"gW\":%d,\"lux\":%d,\"flags\":%d", deviceId,
                   (int)lroundf(pvW), (int)lroundf(loadW), (int)lroundf(gridW), (int)lroundf(lux), dlightOk ? 0 : FLAG_NO_PANEL);
  if (site.batteryKwh > 0) {
    float soc = socWh / (site.batteryKwh * 1000.0f) * 100.0f;
    n += snprintf(body + n, sizeof(body) - n, ",\"bW\":%d,\"soc\":%.1f", (int)lroundf(battW), soc);
  }
  // Which appliances are on, in the shared order (packages/shared/src/appliances.ts).
  n += snprintf(body + n, sizeof(body) - n, ",\"apps\":[");
  for (int i = 0; i < site.applianceCount; i++) n += snprintf(body + n, sizeof(body) - n, i ? ",%d" : "%d", site.appliances[i].on ? 1 : 0);
  n += snprintf(body + n, sizeof(body) - n, "]");
  // The bridge adds siteId and the timestamp, posts it, and acks.
  snprintf(body + n, sizeof(body) - n, "}");
  Serial.printf("@tel %s\n", body);
}

/** Connected = the last post (direct or via the bridge) succeeded recently. */
static bool linkLive() { return lastHttp == 200 && millis() - lastAckAt < 3 * TELEMETRY_INTERVAL_MS + 1000; }

// ---------- calibrate sun (spec §11.4) ----------

static void calibrateSun() {
  if (!dlightOk) return showToast("Connect a solar panel first");
  // Average a short burst so one flicker doesn't set full sun.
  float sum = 0;
  int got = 0;
  for (int i = 0; i < 8; i++) {
    float v;
    if (bhRead(dlightAddr, v) && v > 0) sum += v, got++;
    delay(130);
  }
  if (got == 0 || sum / got < 50) return showToast("Too dark to calibrate");
  luxFull = sum / got;
  prefs.putFloat("luxFull", luxFull);
  char msg[48];
  snprintf(msg, sizeof(msg), "Full sun = %d lux", (int)luxFull);
  showToast(msg);
}

// ---------- screen ----------

static const uint16_t C_BG = 0x0841;      // near-black
static const uint16_t C_CARD = 0x18E3;    // dark grey
static const uint16_t C_TEXT = 0xEF7D;    // light grey
static const uint16_t C_MUTED = 0x9CD3;   // mid grey
static const uint16_t C_SOLAR = 0x347C;   // #338ced
static const uint16_t C_LOAD = 0xE324;    // #e76624
static const uint16_t C_GOOD = 0x0D64;    // #0aac23
static const uint16_t C_BAD = 0xD9E7;     // #dc3c3d

// ---------- zoom: layout space (320×240) → screen ----------

static float uiScale() {
  float fit = fminf((float)M5.Display.width() / UI_LAYOUT_W, (float)M5.Display.height() / UI_LAYOUT_H);
  return fit * UI_ZOOM;
}

static void present() {
  float z = uiScale();
  canvas.pushRotateZoomWithAA(&M5.Display, M5.Display.width() / 2.0f, M5.Display.height() / 2.0f, 0, z, z);
}

/** Screen touch point → layout coordinates (inverse of present()). */
static void toLayout(int sx, int sy, int& lx, int& ly) {
  float z = uiScale();
  lx = (int)((sx - M5.Display.width() / 2.0f) / z + UI_LAYOUT_W / 2.0f);
  ly = (int)((sy - M5.Display.height() / 2.0f) / z + UI_LAYOUT_H / 2.0f);
}

static void fmtPower(char* out, size_t len, float w) {
  float a = fabsf(w);
  if (a >= 1000) snprintf(out, len, "%.1f kW", a / 1000.0f);
  else snprintf(out, len, "%d W", (int)lroundf(a));
}

// Draw text within maxW px: use `big`, fall back to `small`, then truncate with "..".
static void drawFit(const char* text, int x, int y, int maxW, const lgfx::IFont* big, const lgfx::IFont* small) {
  canvas.setFont(big);
  if (canvas.textWidth(text) > maxW) canvas.setFont(small);
  if (canvas.textWidth(text) <= maxW) {
    canvas.drawString(text, x, y);
    return;
  }
  char cut[48];
  strlcpy(cut, text, sizeof(cut));
  for (size_t n = strlen(cut); n > 1; n--) {
    cut[n - 1] = 0;
    char withDots[52];
    snprintf(withDots, sizeof(withDots), "%s..", cut);
    if (canvas.textWidth(withDots) <= maxW) {
      canvas.drawString(withDots, x, y);
      return;
    }
  }
}

static void drawButton(int slot, const char* label, const char* sub, bool on, bool action) {
  int col = slot % 3, row = slot / 3;
  int x = BTN_X0 + col * (BTN_W + BTN_GAP), y = BTN_Y0 + row * (BTN_H + BTN_GAP);
  uint16_t fill = action ? C_CARD : (on ? C_SOLAR : C_BG);
  canvas.fillRoundRect(x, y, BTN_W, BTN_H, 8, fill);
  canvas.drawRoundRect(x, y, BTN_W, BTN_H, 8, on || action ? fill : C_MUTED);
  canvas.setTextDatum(middle_center);
  canvas.setTextColor(on || action ? TFT_WHITE : C_MUTED);
  drawFit(label, x + BTN_W / 2, y + 16, BTN_W - 8, &fonts::FreeSansBold9pt7b, &fonts::Font2);
  canvas.setFont(&fonts::Font0);
  canvas.drawString(sub, x + BTN_W / 2, y + 34);
}

// One of three reading columns: small label, value, sub-line.
static void drawReading(int col, const char* label, const char* value, const char* sub, uint16_t color) {
  const int w = 102, x = 6 + col * (w + 2), y = 86;
  canvas.setTextDatum(top_left);
  canvas.setFont(&fonts::Font0);
  canvas.setTextColor(C_MUTED);
  canvas.drawString(label, x, y);
  canvas.setTextColor(color);
  drawFit(value, x, y + 11, w - 4, &fonts::FreeSansBold9pt7b, &fonts::Font2);
  canvas.setFont(&fonts::Font0);
  canvas.setTextColor(C_MUTED);
  canvas.drawString(sub, x, y + 33);
}

static void draw() {
  canvas.fillScreen(C_BG);
  char buf[64];

  // Header: customer, site line, link status. Everything stays inside 6..314 px.
  bool ok = linkLive();
  const char* state = ok ? "live (usb)" : lastHttp == 0 ? "no bridge" : "api?";
  canvas.fillCircle(309, 10, 4, ok ? C_GOOD : C_BAD);
  canvas.setTextDatum(top_right);
  canvas.setFont(&fonts::Font0);
  canvas.setTextColor(C_MUTED);
  canvas.drawString(state, 301, 6);
  canvas.setTextDatum(top_left);
  canvas.setTextColor(C_TEXT);
  drawFit(site.loaded ? site.customer : "Sunshine Banks", 6, 4, 230, &fonts::FreeSansBold9pt7b, &fonts::Font2);
  canvas.setTextColor(C_MUTED);
  if (site.loaded) snprintf(buf, sizeof(buf), "%s - %s - %.2g kWp%s", site.siteId, site.city, site.kwp,
                            site.batteryKwh > 0 ? " + battery" : "");
  else snprintf(buf, sizeof(buf), "%s", deviceId);
  drawFit(buf, 6, 24, 308, &fonts::Font0, &fonts::Font0);
  canvas.drawFastHLine(6, 35, 308, C_CARD);

  if (!site.loaded) {
    canvas.setTextDatum(middle_center);
    canvas.setTextColor(C_TEXT);
    drawFit("Waiting for the USB bridge...", 160, 100, 300, &fonts::FreeSans9pt7b, &fonts::Font2);
    canvas.setFont(&fonts::Font0);
    canvas.setTextColor(C_MUTED);
    canvas.drawString("laptop: pnpm usb-bridge -- --site <id>", 160, 124);
    if (!dlightOk) {
      canvas.setTextColor(C_BAD);
      canvas.drawString("No solar panel: plug the DLight into Port A", 160, 140);
    }
    present();
    return;
  }

  // Sun: radius and colour follow simulated irradiance (a grey dot when there's no panel).
  float g = dlightOk ? irradianceFromLux(lux, luxFull) / 1000.0f : 0;
  int r = 6 + (int)(14 * g);
  uint16_t sun = M5.Display.color565(80 + (int)(175 * g), 80 + (int)(130 * g), 80 - (int)(60 * g));
  canvas.fillCircle(30, 61, r, sun);
  if (g > 0.4f)
    for (int i = 0; i < 8; i++) {
      float a = i * PI / 4;
      canvas.drawLine(30 + cosf(a) * (r + 3), 61 + sinf(a) * (r + 3), 30 + cosf(a) * (r + 7), 61 + sinf(a) * (r + 7), sun);
    }

  // Solar, the headline number.
  canvas.setTextDatum(top_left);
  canvas.setFont(&fonts::Font0);
  canvas.setTextColor(C_MUTED);
  canvas.drawString("SOLAR NOW", 62, 41);
  if (dlightOk) {
    canvas.setTextColor(C_SOLAR);
    fmtPower(buf, sizeof(buf), pvW);
    drawFit(buf, 62, 52, 130, &fonts::FreeSansBold12pt7b, &fonts::FreeSansBold9pt7b);
  } else {
    // No made-up numbers: say what's missing and how to fix it.
    canvas.setTextColor(C_BAD);
    drawFit("Connect a solar panel", 62, 52, 180, &fonts::FreeSansBold9pt7b, &fonts::Font2);
    canvas.setFont(&fonts::Font0);
    canvas.setTextColor(C_MUTED);
    // What the port actually sees: "nothing" = cable/port/power; an address = wrong unit.
    snprintf(buf, sizeof(buf), "Checked ports A, B, C. Port A sees: %s", portAScan);
    drawFit(buf, 62, 72, 252, &fonts::Font0, &fonts::Font0);
  }
  canvas.setFont(&fonts::Font0);
  canvas.setTextColor(C_MUTED);
  canvas.setTextDatum(top_right);
  if (dlightOk) snprintf(buf, sizeof(buf), "lux %d / %d", (int)lux, (int)luxFull);
  else snprintf(buf, sizeof(buf), "no panel");
  canvas.drawString(buf, 314, 44);
  snprintf(buf, sizeof(buf), "sent %lu", (unsigned long)sent);
  canvas.drawString(buf, 314, 58);

  // Load / battery / grid.
  char val[24], sub[24];
  fmtPower(val, sizeof(val), loadW);
  int on = 0;
  for (int i = 0; i < site.applianceCount; i++) on += site.appliances[i].on;
  snprintf(sub, sizeof(sub), "%d of %d on", on, site.applianceCount);
  drawReading(0, "LOAD", val, sub, C_LOAD);

  if (site.batteryKwh > 0) {
    snprintf(val, sizeof(val), "%d%%", (int)(socWh / (site.batteryKwh * 1000.0f) * 100.0f));
    char p[16];
    fmtPower(p, sizeof(p), battW);
    if (battW > 5) snprintf(sub, sizeof(sub), "charging %s", p);
    else if (battW < -5) snprintf(sub, sizeof(sub), "powering %s", p);
    else snprintf(sub, sizeof(sub), "idle");
    drawReading(1, "BATTERY", val, sub, C_TEXT);
  } else {
    drawReading(1, "BATTERY", "none", "", C_MUTED);
  }

  fmtPower(val, sizeof(val), gridW);
  drawReading(2, "GRID", val, gridW > 5 ? "importing" : gridW < -5 ? "exporting" : "not used", C_TEXT);

  // Buttons.
  for (int i = 0; i < site.applianceCount; i++) {
    snprintf(sub, sizeof(sub), "%d W%s", site.appliances[i].watts, site.appliances[i].on ? "" : " - off");
    drawButton(i, site.appliances[i].label, sub, site.appliances[i].on, false);
  }
  drawButton(5, "Calibrate", "hold: full sun", false, true);

  if (millis() < toastUntil) {
    canvas.fillRoundRect(30, 96, 260, 34, 8, C_CARD);
    canvas.setTextDatum(middle_center);
    canvas.setTextColor(TFT_WHITE);
    drawFit(toast, 160, 113, 248, &fonts::FreeSans9pt7b, &fonts::Font2);
  }
  present();
}

static int hitSlot(int x, int y) {
  for (int slot = 0; slot < 6; slot++) {
    int col = slot % 3, row = slot / 3;
    int bx = BTN_X0 + col * (BTN_W + BTN_GAP), by = BTN_Y0 + row * (BTN_H + BTN_GAP);
    if (x >= bx && x < bx + BTN_W && y >= by && y < by + BTN_H) return slot;
  }
  return -1;
}

// ---------- setup / loop ----------

void setup() {
  auto cfg = M5.config();
  cfg.output_power = true;  // 5 V on Port A for the DLight
  M5.begin(cfg);
  Serial.begin(115200);
  M5.Display.setRotation(1);
  canvas.setPsram(true);
  canvas.createSprite(UI_LAYOUT_W, UI_LAYOUT_H);
  M5.Display.fillScreen(C_BG);  // the border around the zoomed-out UI

  // Factory MAC from eFuse: stable, and available with Wi-Fi off.
  uint64_t mac = ESP.getEfuseMac();
  snprintf(deviceId, sizeof(deviceId), "cores3-%02x%02x%02x", (uint8_t)(mac >> 24), (uint8_t)(mac >> 32), (uint8_t)(mac >> 40));

  prefs.begin("sunshine", false);
  luxFull = prefs.getFloat("luxFull", LUX_FULL_DEFAULT);

  // Port A: make sure its 5 V is on (it powers the DLight), then open M5Unified's bus on the
  // board's own Port A pins. Fall back to the CoreS3 pins if the board didn't set any.
  M5.Power.setExtOutput(true);
  delay(50);  // let the DLight power up
  if (M5.Ex_I2C.getSDA() >= 0 && M5.Ex_I2C.getSCL() >= 0) {
    portASda = M5.Ex_I2C.getSDA();
    portAScl = M5.Ex_I2C.getSCL();
  }
  usePins(portASda, portAScl);
  dlightOk = findDlight();
  scanPortA();
  Serial.printf("[sunshine] %s DLight %s, full sun %.0f lux, screen %dx%d\n", deviceId, dlightOk ? "ok" : "MISSING",
                luxFull, (int)M5.Display.width(), (int)M5.Display.height());

  draw();
}

void loop() {
  M5.update();
  uint32_t now = millis();

  readBridge();
  checkPanel(now);
  // Say hello until the bridge sends the site down.
  if (!site.loaded && now - lastHello >= HELLO_INTERVAL_MS) {
    lastHello = now;
    Serial.printf("@hello {\"d\":\"%s\"}\n", deviceId);
  }

  if (site.loaded) {
    auto t = M5.Touch.getDetail();
    int lx, ly;
    toLayout(t.x, t.y, lx, ly);
    if (t.wasHold() && hitSlot(lx, ly) == 5) {
      calibrateSun();
    } else if (t.wasClicked()) {
      int slot = hitSlot(lx, ly);
      if (slot >= 0 && slot < site.applianceCount) site.appliances[slot].on = !site.appliances[slot].on;
      else if (slot == 5) showToast("Hold to calibrate full sun");
    }

    if (now - lastSense >= SENSE_INTERVAL_MS) {
      float dt = lastSense ? (now - lastSense) / 1000.0f : 0;
      lastSense = now;
      sense(dt);
    }
    if (now - lastPost >= TELEMETRY_INTERVAL_MS) {
      lastPost = now;
      sendTelemetry();
    }
  }

  if (now - lastDraw >= DRAW_INTERVAL_MS) {
    lastDraw = now;
    draw();
  }
}
