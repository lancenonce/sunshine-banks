// Sunshine Banks companion (spec §11, step 6a): the CoreS3 Lite plays a customer's solar panel
// and meter. The M5 DLight unit on Port A, or without one the built-in LTR-553 light sensor, is
// the "sun": lux → simulated irradiance → PV watts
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
static float luxFull = LUX_FULL_DEFAULT;     // full sun for the DLight
static float luxFullAls = LUX_FULL_DEFAULT;  // full sun for the built-in sensor (calibrated separately)
static bool alsOk = false;                   // built-in LTR-553 light sensor answering
static bool dialMode = false;                // the sun dial (potentiometer) sets the sun instead
static float luxFullDial = LUX_FULL_DEFAULT; // the dial's scale: fully right = this many "lux"
// The "panel": the sun dial if switched on, else the DLight if plugged in, else the built-in sensor.
static inline bool panelOk() { return dialMode || dlightOk || alsOk; }
static inline float& fullLux() { return dialMode ? luxFullDial : dlightOk ? luxFull : luxFullAls; }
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

/** Two short tones on the built-in speaker: rising = switched on, falling = switched off. */
static void switchSound(bool on) {
  M5.Speaker.tone(on ? 1320 : 1760, 70, 0, true);
  M5.Speaker.tone(on ? 1760 : 1320, 90, 0, false);  // queued after the first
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
        switchSound(on);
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

// The CoreS3's own ambient light sensor (LTR-553, next to the camera) on the internal bus
// (M5.In_I2C, shared with the PMIC and touch). Used when no DLight is plugged in.

static bool alsStart() {
  if (!M5.In_I2C.scanID(ALS_ADDR, ALS_I2C_HZ)) return false;
  uint8_t part = M5.In_I2C.readRegister8(ALS_ADDR, 0x86, ALS_I2C_HZ);  // PART_ID, 0x92 on an LTR-553
  bool ok = M5.In_I2C.writeRegister8(ALS_ADDR, 0x85, 0x03, ALS_I2C_HZ)    // 100 ms integration, 500 ms rate
            && M5.In_I2C.writeRegister8(ALS_ADDR, 0x80, 0x01, ALS_I2C_HZ);  // ALS active, gain 1x (up to 64k lux)
  Serial.printf("[sunshine] built-in light sensor %s (part 0x%02X)\n", ok ? "ok" : "not responding", part);
  return ok;
}

static bool alsRead(float& out) {
  uint8_t b[4];  // CH1 low, CH1 high, CH0 low, CH0 high: must be read in one burst from 0x88
  if (!M5.In_I2C.readRegister(ALS_ADDR, 0x88, b, 4, ALS_I2C_HZ)) return false;
  float ch1 = b[0] | (b[1] << 8), ch0 = b[2] | (b[3] << 8), sum = ch0 + ch1;
  if (sum <= 0) return out = 0, true;
  // Datasheet lux formula (gain 1x, 100 ms integration: no extra scaling).
  float ratio = ch1 / sum, l;
  if (ratio < 0.45f) l = 1.7743f * ch0 + 1.1059f * ch1;
  else if (ratio < 0.64f) l = 4.2785f * ch0 - 1.9548f * ch1;
  else if (ratio < 0.85f) l = 0.5926f * ch0 + 0.1185f * ch1;
  else l = 0;
  out = l > 0 ? l : 0;
  return true;
}

/** Sun dial position, 0 (night) … 1 (full sun). Averaged to steady the ADC. */
static float readDial() {
  uint32_t sum = 0;
  for (int i = 0; i < 8; i++) sum += analogRead(POT_PIN);
  float f = sum / 8.0f / 4095.0f;
  if (f < POT_DEADBAND) return 0;
  if (f > 1 - POT_DEADBAND) return 1;
  return (f - POT_DEADBAND) / (1 - 2 * POT_DEADBAND);
}

/** The pot's top leg: a GPIO held HIGH while the dial is in use (the header has no 3.3 V pin). */
static void powerDial(bool on) {
  if (on) {
    pinMode(POT_VCC_PIN, OUTPUT);
    digitalWrite(POT_VCC_PIN, HIGH);
  } else {
    pinMode(POT_VCC_PIN, INPUT);
  }
}

// Pin finder: lets a multimeter identify the dial's pins on an unlabelled header.
static uint32_t finderUntil = 0, finderFlip = 0;
static bool finderHigh = false;

static void startPinFinder(uint32_t now) {
  finderUntil = now + PIN_FINDER_MS;
  finderFlip = 0;
  powerDial(true);
  pinMode(POT_PIN, OUTPUT);
  Serial.println("[sunshine] pin finder: G" STR(POT_VCC_PIN) " steady 3.3 V, G" STR(POT_PIN) " flips every second");
}

static void stopPinFinder() {
  finderUntil = 0;
  pinMode(POT_PIN, INPUT);  // back to an analog input
  powerDial(dialMode);
  Serial.println("[sunshine] pin finder off");
}

static void runPinFinder(uint32_t now) {
  if (!finderUntil) return;
  if ((int32_t)(now - finderUntil) >= 0) return stopPinFinder();
  if (now - finderFlip >= 1000) {
    finderFlip = now;
    finderHigh = !finderHigh;
    digitalWrite(POT_PIN, finderHigh ? HIGH : LOW);
  }
}

static void setDialMode(bool on) {
  dialMode = on;
  powerDial(on);
  prefs.putBool("dial", on);
  Serial.printf("[sunshine] sun dial %s\n", on ? "ON (knob on G" STR(POT_PIN) ")" : "off: light sensor");
  showToast(on ? "Sun dial on: turn the knob" : "Sun dial off: light sensor");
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
      showToast(alsOk ? "DLight out: using built-in sensor" : "Solar panel disconnected");
    }
  } else if (now - lastProbe >= PANEL_PROBE_MS) {
    lastProbe = now;
    if (!alsOk) alsOk = alsStart();
    if (findDlight()) {
      dlightOk = true;
      Serial.printf("[sunshine] DLight connected at 0x%02X on Port %c\n", dlightAddr, panelPort);
      showToast(panelPort == 'A' ? "Solar panel connected" : panelPort == 'B' ? "Solar panel connected (Port B)" : "Solar panel connected (Port C)");
    } else if (!alsOk && now - lastScanLog >= 10000) {
      lastScanLog = now;
      scanPortA();  // still missing: say what is (or isn't) on the port
    }
  }
}

static void sense(float dtSec) {
  if (dialMode) {
    lux = finderUntil ? 0 : readDial() * luxFullDial;  // the dial pin is an output while finding
  } else if (dlightOk) {
    float v;
    if (bhRead(dlightAddr, v)) lux = v;
    else dlightOk = false;  // read error: treat as unplugged until the probe finds it again
  } else if (alsOk) {
    float v;
    if (alsRead(v)) lux = v;
    else alsOk = false;
  }
  // No sensor, no solar: never carry an old reading forward or make one up.
  if (!panelOk()) lux = 0;
  pvW = panelOk() ? pvWatts(site.kwp, irradianceFromLux(lux, fullLux())) : 0;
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
                   (int)lroundf(pvW), (int)lroundf(loadW), (int)lroundf(gridW), (int)lroundf(lux), panelOk() ? 0 : FLAG_NO_PANEL);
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
  if (dialMode) return showToast("Dial on: the knob sets the sun");
  if (!panelOk()) return showToast("Connect a solar panel first");
  // Average a short burst so one flicker doesn't set full sun. Each sensor keeps its own value.
  float sum = 0;
  int got = 0;
  for (int i = 0; i < 8; i++) {
    float v;
    if ((dlightOk ? bhRead(dlightAddr, v) : alsRead(v)) && v > 0) sum += v, got++;
    delay(dlightOk ? 130 : 520);  // the built-in sensor updates every 500 ms
  }
  // Any light at all will do: whatever is shining now becomes "full sun".
  if (got == 0) return showToast("Sensor reads 0 lux: shine a light on it");
  fullLux() = sum / got;
  prefs.putFloat(dlightOk ? "luxFull" : "luxFullAls", fullLux());
  char msg[48];
  snprintf(msg, sizeof(msg), "Full sun = %d lux", (int)fullLux());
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

  if (finderUntil) {  // pin finder: instructions only, big and plain
    canvas.setTextDatum(middle_center);
    canvas.setTextColor(C_SOLAR);
    drawFit("PIN FINDER", 160, 30, 300, &fonts::FreeSansBold12pt7b, &fonts::FreeSansBold9pt7b);
    canvas.setTextColor(C_TEXT);
    drawFit("Meter on 20 V DC, black probe on GND", 160, 70, 300, &fonts::FreeSans9pt7b, &fonts::Font2);
    drawFit("Steady 3.3 V = pot outer leg (G" STR(POT_VCC_PIN) ")", 160, 105, 300, &fonts::FreeSans9pt7b, &fonts::Font2);
    drawFit("Flips 0 / 3.3 V = pot middle leg (G" STR(POT_PIN) ")", 160, 135, 300, &fonts::FreeSans9pt7b, &fonts::Font2);
    drawFit("GND = pot other outer leg", 160, 165, 300, &fonts::FreeSans9pt7b, &fonts::Font2);
    canvas.setTextColor(finderHigh ? C_SOLAR : C_MUTED);
    snprintf(buf, sizeof(buf), "G%d now %s   (tap to finish)", POT_PIN, finderHigh ? "3.3 V" : "0 V");
    drawFit(buf, 160, 205, 300, &fonts::FreeSans9pt7b, &fonts::Font2);
    present();
    return;
  }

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
    if (!panelOk()) {
      canvas.setTextColor(C_BAD);
      canvas.drawString("No solar panel: plug the DLight into Port A", 160, 140);
    }
    present();
    return;
  }

  // Sun: radius and colour follow simulated irradiance (a grey dot when there's no panel).
  float g = panelOk() ? irradianceFromLux(lux, fullLux()) / 1000.0f : 0;
  int r = 6 + (int)(14 * g);
  uint16_t sun = M5.Display.color565(80 + (int)(175 * g), 80 + (int)(130 * g), 80 - (int)(60 * g));
  canvas.fillCircle(30, 61, r, sun);
  // Rays turn whenever there's any sun: faster and longer the brighter it is.
  if (g > 0.02f) {
    static float spin = 0;
    spin += 0.05f + 0.25f * g;
    float len = 3 + 6 * g;
    for (int i = 0; i < 8; i++) {
      float a = spin + i * PI / 4;
      canvas.drawLine(30 + cosf(a) * (r + 3), 61 + sinf(a) * (r + 3), 30 + cosf(a) * (r + 3 + len), 61 + sinf(a) * (r + 3 + len), sun);
    }
  }

  // Solar, the headline number.
  canvas.setTextDatum(top_left);
  canvas.setFont(&fonts::Font0);
  canvas.setTextColor(C_MUTED);
  canvas.drawString("SOLAR NOW", 62, 41);
  if (panelOk()) {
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
  if (dialMode) snprintf(buf, sizeof(buf), "dial %d%%", (int)lroundf(lux / luxFullDial * 100));
  else if (dlightOk) snprintf(buf, sizeof(buf), "lux %d / %d", (int)lux, (int)luxFull);
  else if (alsOk) snprintf(buf, sizeof(buf), "built-in %d / %d lux", (int)lux, (int)luxFullAls);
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

// ---------- screen rotation ----------

static uint8_t screenRot = DISPLAY_ROTATION;

/** Apply a rotation, always ending up wide: the UI is a 320×240 landscape layout. */
static void applyRotation(uint8_t r) {
  M5.Display.setRotation(r & 3);
  if (M5.Display.width() < M5.Display.height()) M5.Display.setRotation((r + 1) & 3);
  screenRot = M5.Display.getRotation();
  M5.Display.fillScreen(C_BG);  // the border around the zoomed UI
}

/** Hold on the header: turn the picture 180° (for a device that's upside down in its stand). */
static void flipScreen() {
  applyRotation(screenRot + 2);
  prefs.putUChar("rot", screenRot);
  Serial.printf("[sunshine] screen rotation %d, %dx%d\n", screenRot, (int)M5.Display.width(), (int)M5.Display.height());
}

// ---------- setup / loop ----------

void setup() {
  auto cfg = M5.config();
  cfg.output_power = true;  // 5 V on Port A for the DLight
  M5.begin(cfg);
  M5.Speaker.setVolume(140);  // switch clicks: audible, not shrill
  Serial.begin(115200);
  canvas.setPsram(true);
  canvas.createSprite(UI_LAYOUT_W, UI_LAYOUT_H);

  // Factory MAC from eFuse: stable, and available with Wi-Fi off.
  uint64_t mac = ESP.getEfuseMac();
  snprintf(deviceId, sizeof(deviceId), "cores3-%02x%02x%02x", (uint8_t)(mac >> 24), (uint8_t)(mac >> 32), (uint8_t)(mac >> 40));

  prefs.begin("sunshine", false);
  applyRotation(prefs.getUChar("rot", DISPLAY_ROTATION));
  luxFull = prefs.getFloat("luxFull", LUX_FULL_DEFAULT);
  luxFullAls = prefs.getFloat("luxFullAls", LUX_FULL_DEFAULT);
  dialMode = prefs.getBool("dial", false);
  powerDial(dialMode);
  analogReadResolution(12);
  analogSetPinAttenuation(POT_PIN, ADC_11db);  // full 0–3.3 V range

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
  if (!dlightOk) scanPortA();
  alsOk = alsStart();
  Serial.printf("[sunshine] %s light source: %s, full sun %.0f lux, screen %dx%d rotation %d\n", deviceId,
                dialMode ? "sun dial (G" STR(POT_PIN) ")" : dlightOk ? "DLight" : alsOk ? "built-in sensor" : "NONE",
                panelOk() ? fullLux() : 0.0f,
                (int)M5.Display.width(), (int)M5.Display.height(), screenRot);

  draw();
}

void loop() {
  M5.update();
  uint32_t now = millis();

  readBridge();
  checkPanel(now);
  runPinFinder(now);
  // Before the bridge sends a site, a hold anywhere starts the pin finder (no bridge needed).
  if (!site.loaded) {
    auto t = M5.Touch.getDetail();
    int lx, ly;
    toLayout(t.x, t.y, lx, ly);
    if (t.wasHold() && ly < 36 && !finderUntil) flipScreen();  // hold the top strip: flip 180°
    else if (t.wasHold()) startPinFinder(now);
    else if (t.wasClicked() && finderUntil) stopPinFinder();
  }
  // Say hello until the bridge sends the site down.
  if (!site.loaded && now - lastHello >= HELLO_INTERVAL_MS) {
    lastHello = now;
    Serial.printf("@hello {\"d\":\"%s\"}\n", deviceId);
  }

  if (site.loaded) {
    auto t = M5.Touch.getDetail();
    int lx, ly;
    toLayout(t.x, t.y, lx, ly);
    bool onSolar = hitSlot(lx, ly) < 0 && ly >= 36 && ly < 90 && lx < 200;
    if (t.wasHold() && ly < 36 && !finderUntil) {
      flipScreen();  // hold the header bar: flip 180°
      showToast("Screen flipped");
    } else if (t.wasHold() && hitSlot(lx, ly) == 5) {
      calibrateSun();
    } else if (t.wasHold() && onSolar) {
      startPinFinder(now);
    } else if (t.wasClicked() && finderUntil) {
      stopPinFinder();
    } else if (t.wasClicked()) {
      int slot = hitSlot(lx, ly);
      if (slot >= 0 && slot < site.applianceCount) {
        site.appliances[slot].on = !site.appliances[slot].on;
        switchSound(site.appliances[slot].on);
      }
      else if (slot == 5) showToast("Hold to calibrate full sun");
      else if (slot < 0 && ly >= 36 && ly < 90 && lx < 200) setDialMode(!dialMode);  // tap SOLAR NOW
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
