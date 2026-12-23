# Affixos UWB Device Configurator

Web Bluetooth app for Affixos UWB tags and anchors. One page, two tabs:

- **Configure**: set device ID, network, update interval and position during
  the device's boot-time BLE config window.
- **Firmware update**: over-the-air firmware update (MCUboot + mcumgr SMP over
  BLE) for LC13/LC14 boards. This used to be the separate
  [webdfu](https://github.com/Affixos-Eng/webdfu) page.

**Live page: <https://affixos-eng.github.io/configurator/>**
(Firmware update tab directly: <https://affixos-eng.github.io/configurator/#update>)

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
  window (red/blue LEDs alternate, advertises as `UWB-DFU-<id>`) and switches
  to the **Firmware update** tab. The button only shows up on DFU-capable
  firmware (LC13/LC14 with MCUboot). kkmtags tags don't support DFU.

## Firmware update (OTA)

1. On the **Configure** tab, connect during the 15 s boot window and press
   **Enter DFU mode**. The page switches to the **Firmware update** tab.
2. Press **Scan & connect** and pick `UWB-DFU-…` within 60 s. The page lists
   the image slots on the device.
3. Drop in the signed image: `build_tag/zephyr/zephyr.signed.bin` (or the
   anchor equivalent). The page checks it before upload: MCUboot magic
   `0x96f3b83d`, header/TLV layout, SHA-256 + signature TLVs, size ≤ slot 1
   (0x79000 bytes). A raw `zephyr.bin` or a `.hex` is rejected with an
   explanation.
4. **Upload & install** runs *upload → verify slot 1 hash → mark for test →
   reset*. Progress, speed and ETA are shown; **Cancel upload** aborts.
5. MCUboot copies slot 1 → slot 0 (~10 s, LEDs off) and the new firmware boots
   into its normal 15 s config window.

**Do not disconnect mid-update.** The firmware reboots out of DFU mode as soon
as the client disconnects without an SMP reset, and there is no resume
afterwards: re-enter DFU mode and start again. If nothing connects within
60 s the device leaves DFU mode by itself.

### Manual steps (collapsed section)

| Button | SMP command | Notes |
| --- | --- | --- |
| Upload only | `img upload` (group 1, id 1) | image 0, first request carries `len` + `sha` |
| Mark for test | `img state` write `{hash, confirm:false}` (group 1, id 0) | |
| Confirm | `img state` write `{hash, confirm:true}` / `{confirm:true}` | see note below |
| Reset device | `os reset` (group 0, id 5) | installs slot 1 if marked |
| Erase slot 1 | `img erase` (group 1, id 5) | slot 0 (running app) is untouched |
| Link test | `os echo` (group 0, id 0) | checks write + notify path |
| Refresh | `img state` read | |

**Test vs. confirm (important):** the firmware runs MCUboot in **upgrade-only**
mode (`CONFIG_BOOT_UPGRADE_ONLY=y`) and only starts the SMP server during the
DFU window. A *test* mark therefore already installs the image permanently on
reset (it is copied, never swapped), there is **no revert**, and after the
reboot the device is no longer running SMP, so *confirm* is neither needed nor
possible until you re-enter DFU mode. The flow keeps both buttons so it keeps
working if the firmware later moves to swap mode (test → reset → reconnect →
confirm).

To verify an update, check the firmware version on the **Configure** tab, or
re-enter DFU mode and reconnect: slot 0 should show the new version.

### Advanced

- **GATT write size** (default 140 B): size of each GATT write. Must be ≤
  negotiated ATT MTU − 3. The firmware allows MTU 498; Chrome on Windows, Linux and
  Android usually negotiates a large MTU (up to 517); macOS often ends up around 185 (not verified on this hardware). Web Bluetooth cannot read the
  MTU, so 140 is the safe default (use 20 only for an MTU-23 link).
- **Max SMP frame** (default 2048 B, max 2400): one SMP request may span
  several GATT writes; the firmware reassembles it
  (`CONFIG_MCUMGR_SMP_REASSEMBLY_BT=y`, `CONFIG_MCUMGR_BUF_SIZE=2475`). The
  data chunk per request is computed exactly so header + CBOR fit.
- **Log** shows each step.


## Troubleshooting

- **Device not listed:** the 15 s window has closed. Reset the device and scan
  again right away.
- **"Does not expose the SMP service" on the Firmware update tab:** the OS
  cached the config-mode GATT table. Toggle Bluetooth or forget the device,
  then re-enter DFU mode.
- **Image list or "test" reply times out:** the link MTU is too small for the
  reply (see the firmware caveats below). The page falls back to the hash in
  the image file. If the upload itself stalls, lower **GATT write size**.
- **"This image is already running on the device":** the file has the same
  MCUboot image hash as slot 0. That hash covers the header and payload but
  not the signature, so re-signing the same build doesn't change it. MCUboot
  can't install an image over itself; Zephyr 3.1 firmware accepts the upload,
  then rejects the install with a bare `unknown error (rc=1)`. The page now
  blocks the upload instead. Bump the version in
  `app/uwb_ips/common/version.h`, rebuild, and upload the new
  `zephyr.signed.bin`.
- **Enter DFU mode missing on an LC13/LC14:** the board is running pre-DFU
  firmware, or Chrome cached the old GATT table. Forget the device in
  `chrome://bluetooth-internals` (or in macOS Bluetooth settings) and
  reconnect.

## How the firmware update maps to the firmware

| Firmware (UWB-Firmware PR #31) | Firmware update tab |
| --- | --- |
| Config GATT service `8b7e0001-…`, DFU characteristic `8b7e0006-2c15-4f3a-92c4-bdc3a17e5e21` (write `0x01`) | **Enter DFU mode** on the Configure tab |
| DFU window: 60 s, advertises SMP service `8d53dc1d-1db7-4cd3-868b-8a527460aa84` (128-bit UUID in the ad) with name `UWB-DFU-%04u` in the scan response | `requestDevice` filters: service UUID **or** name prefix `UWB-DFU-`; `optionalServices: [SMP]` |
| SMP characteristic `da2e7828-fbce-4e01-ae9e-261174997c48` (write-without-response + notify) | Writes via `writeValueWithoutResponse`, replies via notifications |
| `CONFIG_MCUMGR_SMP_BT_AUTHEN=n` (no pairing/bonding) | No pairing step |
| `CONFIG_MCUMGR_SMP_REASSEMBLY_BT=y`, buf 2475 | Frames up to 2400 B, split into 140 B writes |
| `CONFIG_BT_L2CAP_TX_MTU=498`, DLE 251 | MTU negotiated by the browser/OS |
| `CONFIG_IMG_ERASE_PROGRESSIVELY=y` | Slow first request → 60 s timeout on request #1, 30 s after |
| Client disconnect ⇒ device reboots; no client in 60 s ⇒ reboot | Warnings, confirm dialog on Disconnect, `beforeunload` guard |
| Slot 1 `0x85000–0xFE000` (484 KB) | Client-side size limit `0x79000` |
| `zephyr.signed.bin` (hdr 0x200, v4.0.0, RSA-2048) | Header/TLV/hash validation; slot 1 hash must equal the file's SHA-256 TLV |
| `CONFIG_BOOT_UPGRADE_ONLY=y` | "test" installs; no confirm needed (see above) |

### Known firmware-side caveats (Zephyr 3.1 tree used by the PR)

- **Replies larger than ATT MTU − 3 are dropped** (Zephyr 3.1 `smp_bt_tx_pkt`
  sends one notification and `bt_att_create_pdu` refuses oversize PDUs). An
  image-state reply with both slots is ≈ 250 B, so the image list (and the reply
  to *test*) needs an MTU ≥ ~255. The upload replies (~15 B) are always fine.
  The page copes: if the list/test reply times out it falls back to the hash
  from the image's own TLV and tells you. Recommended firmware tweak:
  `CONFIG_IMG_MGMT_FRUGAL_LIST=y` (omits `false` flags and `splitStatus`).
- **GATT cache:** the SMP service is registered at runtime only in DFU mode
  while the device keeps the same (identity) address as in config mode. Android
  and macOS may cache the config-mode GATT table and then report
  “does not expose the SMP service”; toggling Bluetooth or forgetting the
  device fixes it.

## Local development

Static files, no build step:

```bash
python3 -m http.server 8000   # open http://localhost:8000 (Web Bluetooth works on localhost)
npm test                      # unit tests for the DFU modules (Node ≥ 21)
```

The tests cover CBOR, SMP framing/fragmentation/reassembly, the MCUboot
header/TLV validator, chunk planning, and the upload loop against a simulated
Zephyr `img_mgmt` server. Put a real `zephyr.signed.bin` at
`tests/fixtures/sample-tag.signed.bin` (gitignored) or set
`WEBDFU_SAMPLE_BIN=/path/to/zephyr.signed.bin` to also check its hash TLV.
CI (`.github/workflows/ci.yml`) runs them on every push and PR.

| File | Purpose |
| --- | --- |
| `index.html` | Page, Configure tab logic, auth gate, tab switching |
| `css/dfu.css` | Firmware update tab and tab bar styles |
| `js/cbor.js` | CBOR encode/decode |
| `js/smp.js` | SMP header/framing, reassembly, request client, commands, error text |
| `js/mcuboot.js` | MCUboot header/TLV parsing and validation |
| `js/upload.js` | Chunk planning + upload loop |
| `js/ble.js` | Web Bluetooth SMP transport |
| `js/dfu.js` | Firmware update tab UI |

Pushing to `main` deploys to GitHub Pages. See `NOTICE.md` for
acknowledgements.

The GATT protocol is specified in the firmware repo at
`docs/BLE_CONFIG_INTERFACE.md`.

## Note on the login

The sign-in screen is a client-side gate only. The salted digest is in the
page source. It keeps casual visitors away from the BLE form but isn't real
security.
