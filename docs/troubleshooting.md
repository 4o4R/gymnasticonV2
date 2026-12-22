# Troubleshooting

This guide covers the issues most likely to affect installation, Bluetooth pairing, and runtime operation.

## Check the Service First

On Raspberry Pi installs, Gymnasticon runs as a systemd service.

```bash
sudo systemctl status gymnasticon
journalctl -u gymnasticon -f
```

Useful signals in the log:

- `radio map`: shows which adapter is used for bike scanning, BLE advertising, heart-rate scanning, and ANT+.
- `bike disconnected`: confirms the bike connection dropped and Gymnasticon is restarting discovery.
- `ANT+ mode`: shows whether ANT+ output is enabled and whether a stick is present.
- `Heart-rate rebroadcast disabled`: heart-rate output was disabled in config (`heartRateEnabled: false`) or, on a single-adapter auto setup, no HR source is available (non-HR bike profile and no strap/watch). Console broadcast heart rate (for example from a Keiser or FTMS bike) and explicit `heartRateEnabled: true` / `heartRateDevice` still enable output.

## Installation Fails During Native Module Build

Native modules are the most common source of install failures. The supported runtime is Node.js 14.21.3.

Confirm the active Node version:

```bash
node --version
npm --version
```

If you are on Raspberry Pi OS, prefer the installer because it pins Node 14 and configures the native build toolchain:

```bash
curl -sSL https://raw.githubusercontent.com/4o4R/gymnasticonV2/main/deploy/install.sh | bash
```

For manual Linux installs, set the build environment before running `npm install`:

```bash
sudo apt-get install -y bluetooth bluez libbluetooth-dev libudev-dev libusb-1.0-0-dev build-essential python3 pkg-config git curl ca-certificates usbutils

NODE_GYP_BIN="$(npm root -g)/node-gyp/bin/node-gyp.js"
export npm_config_node_gyp="$NODE_GYP_BIN"
export npm_config_python=/usr/bin/python3
export CXXFLAGS=-std=gnu++14

npm install
```

If you see `ValueError: invalid mode: 'rU'`, an old `node-gyp`/Python combination is being used. Use the installer on Raspberry Pi OS, or install a modern `node-gyp` and point `npm_config_node_gyp` at it.

## Bluetooth Adapter Is Missing

List adapters:

```bash
hciconfig -a
bluetoothctl list
rfkill list
```

Bring adapters up:

```bash
sudo rfkill unblock bluetooth
sudo hciconfig hci0 up
sudo hciconfig hci1 up
```

If a USB adapter does not appear:

1. Confirm it is visible over USB:
   ```bash
   lsusb
   ```
2. Check kernel logs:
   ```bash
   sudo dmesg | grep -i -E 'bluetooth|hci|firmware'
   ```
3. Try a powered USB hub if the adapter is connected through an OTG cable.

## Broadcom USB Bluetooth Firmware

Some USB BLE dongles, including adapters based on Broadcom BCM20702A1, require firmware before Linux creates `hci1`.

Missing firmware usually appears in `dmesg` as:

```text
Bluetooth: hci1: BCM: firmware Patch file not found
```

Gymnasticon includes `deploy/firmware/brcm/BCM20702A1-0a5c-21e8.hcd`. The Raspberry Pi image and installer copy it to `/lib/firmware/brcm/`. If `hci1` is still missing, verify the file exists on the Pi and reboot.

## App Cannot Pair With Gymnasticon

1. Confirm the bike is powered on and awake.
2. Watch the service logs while pairing:
   ```bash
   journalctl -u gymnasticon -f
   ```
3. Confirm Gymnasticon is advertising as `GymnasticonV2` or the configured `serverName`.
4. If using a Pi Zero / Zero W, prefer a USB BLE dongle for advertising.
5. Remove old pairings from the training app and scan again.
6. Restart the service:
   ```bash
   sudo systemctl restart gymnasticon
   ```

After pairing succeeds, keep in mind:

- A short pause is normal: Gymnasticon reports zero after `bikeReceiveTimeout` (10 seconds by default) and waits `bikeDisconnectTimeout` (60 seconds by default) before treating the bike as lost. Once lost, the app or watch stays connected for `serverReconnectGrace` seconds (60 by default) while the bike is rediscovered, so a pause can keep the receiver connected for up to 120 seconds with defaults. Pedal again to resume real values; if the console stays asleep past the grace period, the output stops and returns once the bike is rediscovered.
- Only one device can connect per advertising adapter; see the Bluetooth and ANT+ Behavior section in the README.
- A USB Bluetooth adapter plugged in after boot is picked up automatically within about 15 seconds while idle (or up to 60 seconds while a ride is active) and becomes the advertising radio; no reboot is needed. Watch the log for `Bluetooth adapters changed`.

## Heart Rate Is Not Rebroadcast

Gymnasticon listens for standard BLE Heart Rate Service peripherals (`0x180D`), excluding its own `serverName` advertisement so it cannot connect to itself. Apple Watch supports that service, but it typically only broadcasts while a workout is running and Apple aims it at GymKit-compatible equipment, so Gymnasticon may not find it. The reliable option is an iPhone bridge app that re-advertises watch heart rate over BLE.

Heart-rate output (BLE Heart Rate Service and ANT+ HRM) is enabled when there is an HR source. The source can be the bike console (for example a Keiser or FTMS broadcast), a BLE heart-rate strap/watch, or both; `heartRateSource` selects `auto` (fresh BLE strap/watch reading first, then console), `bike`, or `sensor`. External BLE heart-rate scanning is enabled automatically when Gymnasticon has a suitable second adapter; on single-adapter Pi Zero systems it is disabled by default for stability, while console heart-rate output still works. Setting `heartRateSource: "sensor"`, `heartRateEnabled: true`, or `heartRateDevice` explicitly opts into BLE scanning even on a single adapter. On a single-adapter auto setup with a non-HR bike the BLE Heart Rate service (`0x180D`) and ANT+ HRM channel are not advertised, so a BLE-paired Garmin Edge cannot mistake the bridge for an HR-only sensor. If you use a BLE Garmin Edge with a Keiser/FTMS bike or a dual-adapter setup that does advertise HR, set `"heartRateEnabled": false` to keep the bridge power/cadence-only, or pair the Edge over ANT+ (profiles use separate channels and device IDs). The USB ANT+ stick only broadcasts; Gymnasticon has no ANT+ heart-rate receive path.

Configuration options:

```json
{
  "heartRateEnabled": true,
  "heartRateSource": "auto",
  "heartRateAdapter": "hci1"
}
```

## ANT+ Output Is Missing

ANT+ requires a compatible USB ANT+ stick. It is independent of Bluetooth adapter assignment.

Check that Linux sees the stick:

```bash
lsusb
journalctl -u gymnasticon -f
```

To force ANT+ on:

```json
{
  "antEnabled": true
}
```

If no stick is present, Gymnasticon continues running in BLE-only mode.

## Windows Development Issues

Windows is useful for source editing, tests, and bot-mode development. Raspberry Pi or Linux remains the recommended runtime environment for Bluetooth work.

If VSCode launches the wrong Node binary, run:

```powershell
nvm use 14.21.3
code .
```

If native modules fail during Windows install, use the Windows setup guide:

- [Windows development setup](windows-dev-setup.md)

## Reporting an Issue

Include:

- Raspberry Pi model or workstation OS.
- Install path used: image, installer, or manual install.
- Node and npm versions.
- Bluetooth adapters from `hciconfig -a`.
- ANT+ stick model if applicable.
- Last 100-200 lines from `journalctl -u gymnasticon`.
- The relevant `/etc/gymnasticon.json` settings with passwords or personal data removed.
