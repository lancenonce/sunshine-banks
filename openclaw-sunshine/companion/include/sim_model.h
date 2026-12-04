// Spec §11.4: lux → simulated solar, plus the home battery. Mirrors scripts/sim-model.ts so the
// CoreS3 and the laptop simulator report the same physics; keep the two in step.
#pragma once
#include <math.h>

static const float PANEL_DERATE = 0.85f;

// G_sim (W/m²) = min(1000, lux / LUX_FULL × 1000)
inline float irradianceFromLux(float lux, float luxFull) {
  if (luxFull <= 0) return 0;
  float g = lux / luxFull * 1000.0f;
  return g < 0 ? 0 : (g > 1000 ? 1000 : g);
}

// P_pv (W) = kWp × 1000 × (G / 1000) × 0.85
inline float pvWatts(float kwp, float irradiance) { return kwp * 1000.0f * (irradiance / 1000.0f) * PANEL_DERATE; }

struct BatteryStep {
  float socWh;
  float bW;  // + charging, − discharging
  float gW;  // + import, − export
};

// Surplus charges the battery, a deficit draws it down to the reserve (1 − depth of
// discharge), power limited to 0.5 C; only the remainder touches the grid.
inline BatteryStep stepBattery(float capWh, float socWh, float pvW, float loadW, float dtSec,
                               float depthOfDischarge = 0.9f) {
  if (capWh <= 0 || dtSec <= 0) return {socWh, 0, loadW - pvW};
  const float maxW = capWh * 0.5f;
  const float surplus = pvW - loadW;
  float bW;
  if (surplus >= 0) {
    float roomW = (capWh - socWh) * 3600.0f / dtSec;
    bW = roomW < 1e-3f ? 0 : fminf(surplus, fminf(maxW, roomW));
  } else {
    float reserveWh = capWh * (1.0f - depthOfDischarge);
    float availW = (socWh - reserveWh) * 3600.0f / dtSec;
    bW = availW < 1e-3f ? 0 : -fminf(-surplus, fminf(maxW, availW));
  }
  float next = socWh + bW * dtSec / 3600.0f;
  next = next < 0 ? 0 : (next > capWh ? capWh : next);
  return {next, bW, loadW - pvW + bW};
}
