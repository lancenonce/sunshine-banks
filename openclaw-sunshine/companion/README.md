# Sunshine Banks companion: CoreS3 Lite firmware

The M5Stack CoreS3 Lite acts as one customer's solar panel and meter (spec §11). The light
sensor stands in for the sun:

- **Solar:** lux → simulated irradiance → PV watts for the customer's financed kWp
  (spec §11.4).
- **Appliances:** touch buttons switch them on and off.
- **Battery:** a battery model matching `scripts/sim-model.ts` charges from surplus and
  covers deficits.

**USB only, no Wi-Fi.** The device prints its readings over the USB cable every 2 s. On the
laptop, `pnpm usb-bridge` posts them to `sunshine-api` and sends the customer's details
down to the device. The protocol is in `scripts/usb-protocol.ts`.

## Hardware

- M5Stack CoreS3 Lite, connected to the laptop by USB-C. The cable carries data as well as power.
- M5 **DLight unit** (BH1750FVI, I²C address 0x23) on **Port A**, the red HY2.0 connector
  (SDA = G2, SCL = G1). The CoreS3's internal LTR-553 is not used.

## Flash (once, or after firmware changes)

```
cd openclaw-sunshine/companion
~/.platformio/penv/bin/pio run -t upload
```

You can also use the PlatformIO sidebar in VS Code: open this folder, then click Upload. If
an upload doesn't start, hold the reset button until the green LED blinks to enter download
mode, then upload again.

## Run

With the API running, from the repo root:

```
pnpm usb-bridge -- --site abuja-001
```

The bridge finds the CoreS3 at `/dev/cu.usbmodem*` (pass `--port` to choose another),
sends it the customer's site, and forwards each reading. It also prints the device's log
lines.

Only one program can hold the serial port, so close `pio device monitor` before starting
the bridge.

## On the device

- **Header:** customer name, site, kWp, and a status dot. Green "live (usb)" means the
  bridge is posting successfully.
- **Sun:** grows and brightens with light. Below it: solar watts, load, battery charge
  (± power) and grid.
- **Buttons:** tap one to switch an appliance on or off. Appliances come from the
  customer's quote, or a generic fridge/fans/TV/AC set if there isn't one.
- **Calibrate:** shine the phone flashlight (or the sun) on the DLight and **hold**
  Calibrate. That light level becomes "full sun", and it's kept across reboots.

## Troubleshooting

| Problem | Fix |
|---|---|
| Screen: `Waiting for the USB bridge...` | Start `pnpm usb-bridge -- --site <siteId>` on the laptop. |
| Screen: `no bridge` or `api?` | The bridge isn't running, or the API is down. Check the bridge output. |
| Bridge: `No CoreS3 found on USB` | Replug the cable. Some USB-C cables are power-only. |
| Bridge: `Couldn't configure /dev/cu…` | `pio device monitor` is holding the port. Close it. |
| Screen: `Connect a solar panel` (dashboard: `No panel`) | The DLight is the panel. Plug it into Port A (not B or C); it's picked up within 2 s, no reboot. Until then solar reads 0 and is flagged as not measured, never invented. |
