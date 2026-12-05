// Firmware tunables. USB only: no Wi-Fi, no secrets.
#pragma once

// M5 DLight unit (BH1750FVI) on Port A: the CoreS3 external I2C bus.
#define DLIGHT_SDA 2
#define DLIGHT_SCL 1
#define DLIGHT_ADDR 0x23
#define DLIGHT_ADDR_ALT 0x5C  // BH1750 with its ADDR pin high
#define DLIGHT_I2C_HZ 100000
// The DLight stands in for the solar panel. Without it there is no solar reading: the device
// says "Connect a solar panel", reports 0 W and sets this telemetry flag (never invented values).
#define FLAG_NO_PANEL 1
// How often to look for a DLight that was plugged in (or pulled out) while running.
#define PANEL_PROBE_MS 2000

// The CoreS3's built-in ambient light sensor (LTR-553) on the internal bus: the fallback "sun".
#define ALS_ADDR 0x23
#define ALS_I2C_HZ 400000

// Sun dial: a potentiometer (e.g. B50K) on the back header. Middle leg (wiper) → POT_PIN,
// outer legs → 3.3 V and GND (never 5 V: the ESP32-S3 pins are 3.3 V only). Must be an ADC1
// pin (G1–G10); G5, G6 and G7 also work. Tap "SOLAR NOW" on screen to switch dial ↔ sensor.
#define POT_PIN 10
// No 3.3 V pin on the back header: this GPIO is driven HIGH (3.3 V) to power the pot's
// top leg in dial mode. A 50k pot draws ~66 µA, far within a GPIO's limit.
#define POT_VCC_PIN 5
#define POT_DEADBAND 0.02f
// Pin finder (hold SOLAR NOW): POT_VCC_PIN steady 3.3 V, POT_PIN flips 0 ↔ 3.3 V every second,
// so a multimeter on DC volts can tell which header pins they are. Ends after this long or on a tap.
#define PIN_FINDER_MS 120000
#define STR_(x) #x
#define STR(x) STR_(x)  // the last 2% at each end snaps to night / full sun

// Lux that counts as full sun until "Calibrate sun" stores a venue value (spec §11.4).
#define LUX_FULL_DEFAULT 20000.0f

#define SENSE_INTERVAL_MS 1000
#define TELEMETRY_INTERVAL_MS 2000
#define DRAW_INTERVAL_MS 250

// The UI is laid out at 320×240 and scaled onto the screen, centred. 1.0 = edge to edge;
// lower zooms out (smaller, with a border). Scale also adapts if the screen isn't 320×240.
#define UI_LAYOUT_W 320
#define UI_LAYOUT_H 240
// Screen rotation, 0–3 (each step turns the picture 90° clockwise). 1 came out turned 90°
// clockwise on our CoreS3, so 0. The firmware always picks a wide (landscape) rotation; if the
// picture is upside down, press and hold the header bar to flip it 180° (remembered).
#define DISPLAY_ROTATION 0
#define UI_ZOOM 0.9f
// Until the USB bridge sends the site, say hello this often.
#define HELLO_INTERVAL_MS 1000

// Battery state of charge at boot, 0..1.
#define BATTERY_START_SOC 0.5f

// Appliance buttons on screen (the sixth slot is the calibrate button).
#define MAX_APPLIANCES 5
