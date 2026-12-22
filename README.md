# Affixos UWB Device Configurator

Web Bluetooth page for configuring Affixos UWB tags and anchors during their
boot-time BLE config window.

**Live page: <https://affixos-eng.github.io/configurator/>**

Companion OTA tool: **Web DFU** — <https://affixos-eng.github.io/webdfu/>

## Requirements

- A Chromium browser with Web Bluetooth: Chrome, Edge or Opera on desktop or
  Android. Safari and Firefox are not supported.
- The page must be served over https or from `localhost` (GitHub Pages is
  fine).

## Usage

1. Open the [live page](https://affixos-eng.github.io/configurator/) and sign in.
2. Power-cycle or reset the device. It accepts config connections only during
   its **15-second boot window**, before UWB and mesh start.
3. Press **Scan**, pick the device, and connect.
4. Edit the settings and save. The device reboots to apply them.

### Settings

| Field | Range | Notes |
|---|---|---|
| Device ID | 1–65534 | Tags 1–1000, gateway 1001, relay anchors 1002+ |
| Network ID | 1–255 | Must match across tags and anchors |
| Update interval (s) | 1–3600 | Tags only |
| X / Y / Z (m) | int16 | Anchor position; X/Y hidden for tags |

### Device control

- **Reboot**: restart the device.
- **Factory reset**: wipe stored settings back to the firmware defaults.
- **Enter DFU mode**: reboots the device into a 60 s over-the-air update
  window (red/blue LEDs alternate, advertises as `UWB-DFU-<id>`). Then open the
  [Web DFU page](https://affixos-eng.github.io/webdfu/) and upload
  `zephyr.signed.bin`. The button only shows up on DFU-capable firmware
  (LC13/LC14 with MCUboot). kkmtags tags don't support DFU.

## Troubleshooting

- **Device not listed:** the 15 s window has closed. Reset the device and scan
  again right away.
- **Enter DFU mode missing on an LC13/LC14:** the board is running pre-DFU
  firmware, or Chrome cached the old GATT table. Forget the device in
  `chrome://bluetooth-internals` (or in macOS Bluetooth settings) and
  reconnect.

## Local development

It's a single static file, so there's no build step:

```bash
python3 -m http.server 8000
# open http://localhost:8000
```

Pushing to `main` deploys to GitHub Pages.

The GATT protocol is specified in the firmware repo at
`docs/BLE_CONFIG_INTERFACE.md`.

## Note on the login

The sign-in screen is a client-side gate only. The salted digest is in the
page source. It keeps casual visitors away from the BLE form but isn't real
security.
