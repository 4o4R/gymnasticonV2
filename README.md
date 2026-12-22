# Gymnasticon

![Gymnasticon Logo](docs/gymnasticon.jpg)

Gymnasticon turns supported indoor bikes into standards-based cycling sensors. It connects to the bike console, normalizes power/cadence/speed data, and rebroadcasts the ride over Bluetooth LE and ANT+ so training apps and bike computers can pair with the bike as if it were a native power meter.

![Gymnasticon System Diagram](docs/diagram.png)

## Highlights

- Runs headlessly on Raspberry Pi hardware.
- Supports Bluetooth LE bike profiles, Peloton serial data, and Keiser broadcast data.
- Broadcasts standard Bluetooth Cycling Power and Cycling Speed/Cadence services.
- Optionally broadcasts ANT+ Bicycle Power, Bicycle Speed and Cadence, Heart Rate Monitor, and FE-C indoor trainer profiles with a compatible USB ANT+ stick (set up automatically; no extra flags needed).
- Optionally uses external BLE heart-rate straps/watches and standard BLE Cycling Speed and Cadence (CSC) sensors for heart rate, wheel speed, and crank cadence.
- Includes Raspberry Pi images, a one-line installer, and manual Linux install instructions.
- Supports dual Bluetooth adapters for more reliable scanning, advertising, and heart-rate rebroadcast.

Gymnasticon is not affiliated with Zwift, Peloton, Garmin, Wahoo, Apple, or the bike manufacturers listed here.

## Quick Start

Choose the install path that matches your hardware.

| Hardware | Recommended path | Notes |
| --- | --- | --- |
| Raspberry Pi Zero 2 W, Pi 3, Pi 4, Pi 400, CM | Modern image or installer | Uses Raspberry Pi OS Bookworm. |
| Raspberry Pi Zero / Zero W | Legacy image | Bring a USB Bluetooth LE dongle. |
| Raspberry Pi 5 | Installer | Use Raspberry Pi OS Bookworm. |
| Development workstation | Manual install | Useful for local testing and bot mode. |

### Option 1: Flash a Raspberry Pi image

Use this path for the fastest appliance-style setup.

1. Download the right image from the [latest release](https://github.com/4o4R/gymnasticonV2/releases/latest):
   - Modern: `Gymnasticon-modern-*.img.xz`
   - Legacy: `Gymnasticon-legacy-*.img.xz`
2. Verify the checksum from the release assets:
   ```bash
   sha256sum -c Gymnasticon-*-*.img.xz.sha256
   ```
   On macOS use `shasum -a 256 -c Gymnasticon-*-*.img.xz.sha256`.
3. Flash the `.img.xz` with Raspberry Pi Imager, balenaEtcher, or `dd`.
4. Open the FAT partition named `bootfs` (the only partition macOS normally shows). Copy `gymnasticon-wifi.env.example` to `gymnasticon-wifi.env`, then set `WIFI_COUNTRY`, `WIFI_SSID`, and `WIFI_PSK`.
5. Optional: copy `gymnasticon.json` to the top level of `bootfs` to override the default bike profile. To enable SSH, copy `gymnasticon-ssh.env.example` to `gymnasticon-ssh.env`, set `SSH_ENABLE=1`, and add an `SSH_AUTHORIZED_KEY` or `SSH_PASSWORD`. Images ship with no default password, no console autologin, and SSH disabled.
6. Boot the Pi. The first boot of a fresh image reboots once on its own while it enables the read-only overlay; let it finish. `bootfs` is remounted read-only after boot; edit it from another computer or remount it read-write as root.
7. Power on the bike, then pair your app with `GymnasticonV2`. The sensor stays available after you stop pedaling, so you can pause, leave and come back without re-pairing.

Check the service:

```bash
sudo systemctl status gymnasticon
journalctl -u gymnasticon -f
```

### Option 2: Install on Raspberry Pi OS

Use this path when you already have Raspberry Pi OS installed or when you are targeting Pi 5.

```bash
curl -sSL https://raw.githubusercontent.com/4o4R/gymnasticonV2/main/deploy/install.sh | bash
```

The installer pins Node.js 14.21.3, installs the native build dependencies, copies the default configuration to `/etc/gymnasticon.json`, and enables the `gymnasticon` systemd service. Re-running it reuses an existing `/opt/gymnasticon` checkout and keeps `/etc/gymnasticon.json`.

After installation:

```bash
sudo systemctl status gymnasticon
journalctl -u gymnasticon -f
sudo nano /etc/gymnasticon.json
sudo systemctl restart gymnasticon
```

### Option 3: Manual Linux install

Manual installation is intended for development machines, non-Pi Linux hosts, or users who need to audit each dependency.

Requirements:

- Node.js 14.21.3. The native Bluetooth and serial stack is pinned to Node 14 for Raspberry Pi Zero compatibility.
- Debian packages for Bluetooth, USB, build tools, Python 3, `pkg-config`, and `usbutils` (`lsusb` is available for diagnostics).
- A Bluetooth LE adapter (dual adapters are recommended when scanning for a bike and a BLE heart-rate strap at the same time). ANT+ output also requires a compatible USB ANT+ stick.

Install:

```bash
sudo apt-get install -y bluetooth bluez libbluetooth-dev libudev-dev libusb-1.0-0-dev build-essential python3 pkg-config git curl ca-certificates usbutils

sudo git clone https://github.com/4o4R/gymnasticonV2.git /opt/gymnasticon
cd /opt/gymnasticon

# npm 6 (bundled with Node 14) ships node-gyp 5 inside npm itself, so the path
# "$(npm root -g)/node-gyp/bin/node-gyp.js" does not exist on a stock install.
# Install a Node 14 compatible node-gyp explicitly before deriving the path.
sudo npm install -g node-gyp@9 --unsafe-perm

NODE_GYP_BIN="$(sudo npm root -g)/node-gyp/bin/node-gyp.js"
test -f "$NODE_GYP_BIN" || { echo "node-gyp not found at $NODE_GYP_BIN" >&2; exit 1; }

export npm_config_node_gyp="$NODE_GYP_BIN"
export npm_config_python=/usr/bin/python3
export CXXFLAGS=-std=gnu++14

sudo env npm_config_node_gyp="$NODE_GYP_BIN" npm_config_python=/usr/bin/python3 CXXFLAGS=-std=gnu++14 npm install --production --unsafe-perm
sudo setcap cap_net_raw+eip "$(command -v node)"

sudo install -d -m 755 /opt/gymnasticon/bin
sudo install -m 755 deploy/pi-sdcard/stage-gymnasticon/00-install-gymnasticon/files/gymnasticon-wrapper.sh /opt/gymnasticon/bin/gymnasticon
sudo install -m 644 deploy/pi-sdcard/stage-gymnasticon/00-install-gymnasticon/files/gymnasticon.json /etc/gymnasticon.json
sudo ln -sf /etc/gymnasticon.json /opt/gymnasticon/gymnasticon.json
sudo install -m 644 deploy/gymnasticon.service /etc/systemd/system/gymnasticon.service
sudo systemctl daemon-reload
sudo systemctl enable --now gymnasticon
```

### Option 4: Build a custom image

For release work or customized Raspberry Pi images, use the WSL/Linux image build guide:

- [Build the SD image](docs/build-sd-image.md)

## Configuration

Installed systems read `/etc/gymnasticon.json`. Image-based installs can also accept a `gymnasticon.json` file placed at the top level of the macOS-visible `bootfs` partition. On the running Pi, that same partition is mounted at `/boot/firmware` on Bookworm or `/boot` on Buster. When `bootfs/gymnasticon.json` exists it is copied over `/etc/gymnasticon.json` on **every** boot; remove it from `bootfs` if you want to manage `/etc/gymnasticon.json` on the running system. Image roots use a read-only overlay, so edits to `/etc` on the running Pi are lost after a reboot by default. The `no_read_only` flag on `bootfs` only affects the first-boot overlay decision; after the overlay is active, use `overctl` (for example `sudo overctl -w` or `sudo overctl -r`) to choose the next-boot read-write/read-only mode.

A config file only needs the settings you want to change, for example `{"powerScale": 0.95}`. Anything left out uses the defaults below, and the startup log lists each setting read from the file. Malformed JSON (including a UTF-8 BOM or trailing comma) and invalid value types are reported as warnings, and invalid values fall back to their defaults instead of stopping the service.

Default configuration:

```json
{
  "bike": "autodetect",
  "defaultBike": "keiser",
  "serverName": "GymnasticonV2",
  "bikeReceiveTimeout": 10,
  "bikeDisconnectTimeout": 60,
  "serverReconnectGrace": 60,
  "powerScale": 1,
  "powerOffset": 0
}
```

Common options:

| Option | Purpose |
| --- | --- |
| `bike` | Select a fixed profile such as `flywheel`, `peloton`, `ic4`, `ic5`, `ic8`, `ftms`, `keiser`, `bot`, or `autodetect`. |
| `ftmsAddress` | Pin the `ftms` profile to one bike by MAC address. |
| `ftmsIdleTimeout` | Seconds without pedalling before the `ftms` profile releases the bike so its console can sleep (`0` disables; default 600). |
| `ftmsConsoleSleep` | Seconds the console stays awake after that release; the profile waits for it before reconnecting and extends the connect budget automatically (default 240). |
| `ic4Address` / `ic5Address` / `ic8Address` | Pin the Schwinn IC4 (including IC Bike / Schwinn 290), LifeFitness IC5, or Schwinn IC8 / Bowflex C6 profile to one bike by MAC address. |
| `defaultBike` | Fallback profile when autodetect does not find a supported bike. |
| `serverName` | Bluetooth advertisement name shown to training apps. |
| `bikeReceiveTimeout` | Seconds without bike telemetry before the outputs report zero (`0` disables). |
| `bikeDisconnectTimeout` | Seconds without bike telemetry before Gymnasticon reconnects the bike (`0` disables). |
| `connectionRetryDelay` | Milliseconds before retrying a failed bike scan/connect attempt (default 5000). After 20 minutes of continuous waiting for the bike, retries slow to a 20-second gap to reduce radio listening; a successful connection restores the configured delay. |
| `serverReconnectGrace` | Seconds an app or watch stays connected while the bike reconnects (`0` drops it immediately). |
| `bikeAdapter` | Bluetooth adapter used to connect to the bike, for example `hci0`. |
| `serverAdapter` / `serverAdapters` | Bluetooth adapter or adapters used to advertise Gymnasticon. On a Pi Zero 2 W with a USB dongle, set `"serverAdapters": ["hci1", "hci0"]` to enable multi-output on both adapters. This makes the onboard radio scan for the bike and advertise at the same time, which Gymnasticon avoids by default on the Zero 2 W; use it only on the Bookworm image, and remove it if Bluetooth drops mid-ride. |
| `bleMultiOutput` | Mirror BLE output across multiple adapters when available. |
| `antAuto` / `antEnabled` | Automatically or explicitly enable ANT+ output (`--ant-auto` / `--ant-enabled`; `--ant-plus` remains supported). |
| `antHrmEnabled` / `antFeCEnabled` / `antSplitSpeedCadenceEnabled` | Additive ANT+ profiles, all enabled by default: heart-rate monitor, FE-C indoor trainer (telemetry only), and dedicated bike speed/cadence sensors. Set any to `false` in `gymnasticon.json` if you do not want extra sensors advertised. In auto mode the ANT+ HRM channel opens lazily on the first valid heart rate above 0; setting `antHrmEnabled: false` disables it in every mode. |
| `powerScale` / `powerOffset` | Calibrate reported wattage. |
| `powerSmoothing` | Exponential smoothing factor for reported power (`0`–`1`, default `0.8`; higher is smoother/slower, `0` disables smoothing). Values at or above `1` are capped just below `1` so power never freezes at the first sample. Zero power always resets the filter immediately. |
| `speedFallback` | Optional object (`circumferenceM`, `gearFactor`, `min`, `max`) for the cadence-based speed estimate used when a bike has no native speed, and for the wheel circumference of an enabled external BLE CSC speed sensor. The same values can be passed as `--speed-circumference`, `--speed-gear-factor`, `--speed-min`, and `--speed-max`; explicit flags override the JSON object. |
| `keiserAddress` / `keiserEquipmentId` | Isolate one Keiser console by MAC address or by the equipment ID printed on the console (0–200). The equipment ID keeps working when the adapter reports no usable address. |
| `heartRateEnabled` / `heartRateAdapter` | Control heart-rate output and optional external BLE heart-rate scanning. `heartRateEnabled: false` disables both BLE HR and ANT+ HRM entirely. Explicit configuration (`heartRateEnabled: true`, a non-empty `heartRateDevice`, `heartRateSource: "sensor"`, or `heartRateSource: "bike"` on a Keiser/FTMS bike) enables the BLE Heart Rate service (`0x180D`) and ANT+ HRM from startup. In auto mode (`heartRateSource: "auto"` with `heartRateEnabled` unset and no `heartRateDevice`), a single-adapter setup does not expose BLE `0x180D`; dual-adapter auto still exposes it and scans for a BLE strap. In auto mode the ANT+ HRM channel opens lazily on the first valid heart rate above 0 (console or BLE) and stays open until ANT+ stops. This avoids Garmin Edge devices classifying the bridge as HR-only; `heartRateEnabled: false` remains a manual fallback. |
| `heartRateSource` | `auto` (default: fresh BLE strap/watch reading, then console broadcast), `bike` (console broadcast only), or `sensor` (BLE strap/watch only). |
| `heartRateDevice` | Optional case-insensitive name filter for the BLE heart-rate strap or watch. Setting it also opts into BLE heart-rate scanning on a single-adapter system. |
| `speedSensorEnabled` / `speedSensorName` | Opt into an external BLE Cycling Speed and Cadence (CSC `0x1816` / `0x2a5b`) wheel sensor; disabled by default to avoid extra scanning on single-radio Pi Zero systems. The wheel sensor supplies speed when the bike reports none. `speedSensorName` narrows discovery to a matching advertised name on a CSC device. |
| `cadenceSensorEnabled` / `cadenceSensorName` | Opt into an external BLE CSC crank sensor (same standard service); disabled by default. The sensor supplies cadence when the bike reports none. `cadenceSensorName` narrows discovery to a matching advertised name on a CSC device. |
| `sensorConnectTimeout` | Initial scan/connect window in seconds for an enabled external BLE sensor, including a heart-rate strap/watch (default 8). Failed scans are retried with backoff while the bike stays connected. |

Most users can leave the defaults in place and rely on autodetection.

## Supported Bikes

| Bike | Input | Notes |
| --- | --- | --- |
| Flywheel | Bluetooth LE | Reads bike power and cadence. |
| Peloton Bike | USB serial | Requires the active cable setup documented by the original Gymnasticon project. Power and cadence reset independently when their serial stream stops. |
| Schwinn IC4 / IC8 / Bowflex C6 | Bluetooth LE | IC8/C6 prefers native FTMS power when the console publishes it and falls back to cadence + resistance estimation; CSC wheel data can supply speed when FTMS speed is absent. |
| Schwinn 290 recumbent | Bluetooth LE FTMS | Auto-detected through the IC4-compatible FTMS profile. Unverified: no capture from a real 290 has been validated yet. |
| Keiser M Series (M3i, M3i-TBT, M3iX) | Bluetooth broadcast | Reads power, cadence, console heart rate (5 kHz strap), native distance, gear, calories, and duration. Select by MAC address or by a unique console equipment ID; use `keiserEquipmentId` for rotating MAC addresses. |
| LifeFitness IC5 | Bluetooth LE | Uses the FTMS profile and reports native power when the console publishes it. IC5-specific power estimation is not implemented. |
| Abilica SP900 (iConsole+) and other standard FTMS bikes | Bluetooth LE FTMS | `ftms` profile. iConsole+ consoles are auto-detected; for other FTMS bikes set `"bike": "ftms"` (add `ftmsAddress` if several FTMS devices are nearby). Reads native power, cadence, speed, resistance, and console heart rate when the console publishes them. Split records (the More Data flag) are reassembled; a console that keeps More Data set on self-contained frames still emits when field flags repeat, and an expired fragment is discarded instead of leaking old values into a later record. Power/cadence/heart-rate/resistance values omitted from frames expire after 5 seconds; speed clears on the first frame without it. Resistance is parsed for diagnostics but is not rebroadcast. An idle bike is released after `ftmsIdleTimeout` seconds so its console can sleep. |

Known limitations:

- IC5 and Schwinn 290 field layouts are only proven against the IC4-compatible FTMS frames this project already handles. Real captures from those consoles are still needed to confirm per-console layouts and whether they publish power at all.
- An explicit `keiserEquipmentId` selects that equipment ID even if the console rotates its MAC. A MAC-only selection remains strict when an address is available; an unknown address can fall back to the captured equipment ID. Consoles sharing the factory-default equipment ID `0` are only distinguishable by MAC, so assign unique IDs when running several consoles.
- Keiser distance is broadcast in 0.1 km or 0.1 mile steps, so speed derived from it is an average held between increments (with the heart rate, gear, calories, and duration fields available for diagnostics). Keiser's console heart-rate receiver uses the 5 kHz strap format; a BLE/ANT+ watch broadcast is received directly by Gymnasticon instead.
- FTMS resistance uses the existing IC8/C6 two-byte, 0–100 console layout (and the console's one-byte resistance characteristic when present) for estimation. Console-specific resistance ranges and field layouts still require real captures.
- The recorded SP900 capture has one trailing vendor byte after the standard fields the flags declare. The parser consumes every declared standard field and reports trailing vendor bytes separately; Gymnasticon does not interpret them.
- Keiser gear, calories, and duration are exposed through the Keiser client's diagnostics/stats and throttled `[keiser]` log line; they are not rebroadcast over BLE or ANT+.

## Supported Outputs

Gymnasticon presents the bike as standard fitness sensors:

- Bluetooth LE Cycling Power Service
- Bluetooth LE Cycling Speed and Cadence Service
- Bluetooth LE Heart Rate Service (config-driven: explicit HR settings enable it from startup, dual-adapter auto exposes it, and single-adapter auto hides it; fed by console broadcast heart rate, a BLE strap, or a watch's heart-rate broadcast)
- Optional ANT+ Bicycle Power profile (device id = `antDeviceId`)
- Optional ANT+ Bicycle Speed and Cadence profile (next device id after power)
- Additive ANT+ Heart Rate Monitor profile (device type `0x78`, next device id; eager with explicit HR config, or opens lazily on the first valid HR above 0 in auto mode)
- Additive ANT+ Bike Speed (`0x7B`) and Bike Cadence (`0x7A`) profiles for receivers that expect single-purpose speed/cadence sensors
- Additive ANT+ FE-C indoor trainer profile (device type `0x11`) publishing general FE data and specific trainer power/cadence data. FE-C is telemetry-only: it never changes resistance, because spin-bike resistance is manual.

Additional ANT+ profiles take sequential device IDs from `antDeviceId`, skipping the wildcard `0` and wrapping within `1`–`65535` so profiles never collide near the top of the range. The FE-C/ANT+ identity defaults (manufacturer `0xFFFF`, model `1`, serial `1`) are placeholders and can be overridden through `AntServer` options.

Compatible apps and devices include Zwift, TrainerRoad, Rouvy, FulGaz, mPaceline, Garmin watches and bike computers, Wahoo ELEMNT devices, and other clients that support standard BLE or ANT+ cycling sensors. The extra ANT+ profiles are designed to work with Garmin watches (including Epix 2) and sensor-controlled fans such as the Wahoo KICKR HEADWIND without any command-line setup.

### Garmin watch + KICKR HEADWIND

- The HEADWIND should pair to the watch's own ANT+ heart-rate broadcast. Turn on **Broadcast During Activity** on the watch and keep the Raspberry Pi a few metres away while pairing the fan.
- Pair only the bridge's ANT+ Power and Speed/Cadence sensors on the watch — not its HR sensor or FE-C trainer.
- Strap riders who want BLE heart rate from the bridge should set `heartRateEnabled: true` (or configure `heartRateSource`/`heartRateDevice`).

## Apple Watch Heart Rate

Apple Watch does support the standard BLE Heart Rate Service, but it typically exposes it only while a workout is running, and Apple targets that capability at GymKit-compatible gym equipment rather than generic BLE receivers. Whether Gymnasticon discovers the watch depends on the watchOS version and workout state, so the reliable option is an iPhone bridge app that re-advertises watch heart rate over BLE; keep the iPhone near the Raspberry Pi.

Known bridge options include:

- HeartCast
- BlueHeart
- Echo Heart Rate

Once the bridge is advertising, Gymnasticon can detect the standard heart-rate peripheral and forward the value alongside bike metrics.

## Optional BLE Sensors

Gymnasticon can use an external BLE strap/watch for heart rate and optional standard Cycling Speed and Cadence (CSC) sensors for wheel speed or crank cadence:

- **Heart rate:** a BLE strap or a watch that broadcasts the Heart Rate Service (`0x180D`) can feed the BLE HR output (when BLE HR is enabled) and the ANT+ HRM channel. `heartRateSource: "auto"` prefers a fresh BLE reading and falls back to console heart rate (for example Keiser's 5 kHz strap) when the BLE reading is missing or older than 10 seconds. Gymnasticon excludes its own `serverName` advertisement from HR discovery. Readings from a sensor that stops notifying are dropped after a stale timeout, and failed devices are backed off before rediscovery.
- **Speed/cadence sensors:** standard CSC service `0x1816` / characteristic `0x2a5b`. Scanning is opt-in (`speedSensorEnabled`, `cadenceSensorEnabled`) to avoid unnecessary radio use on single-adapter systems. When enabled, an external wheel speed reading is used only when the bike does not report native speed; an external cadence reading is used when the bike does not report cadence. Readings older than 5 seconds are ignored; duplicate notifications and implausible counter jumps are ignored. A combined wheel+crank sensor is shared by both enabled clients instead of each client fighting for the link.
- **Precedence:** native bike speed first, then external CSC wheel speed, then the cadence-based speed estimate; native bike cadence first, then external CSC cadence.

## Bluetooth and ANT+ Behavior

Gymnasticon detects available Bluetooth adapters and assigns radio roles automatically:

- The bike adapter scans for and connects to the bike.
- The server adapter advertises Gymnasticon to training apps.
- Dual-adapter Pi Zero setups prefer the onboard adapter for bike scanning and a USB BLE dongle for advertising.
- Multi-output mode can mirror BLE advertising across multiple suitable adapters.
- Each advertising adapter accepts one training app or watch connection at a time. To use two devices at once (for example a watch plus a phone), enable multi-output across two adapters; both advertise the same data and each can host one connection. On Pi 3, Pi 4, Pi 400, and CM4 with a USB dongle, automatic roles advertise on both the onboard adapter and the dongle. On a Pi Zero 2 W, automatic roles advertise only on the USB dongle (the onboard radio is reserved for bike scanning); to advertise on both radios there, set `"serverAdapters": ["hci1", "hci0"]` explicitly. This makes the onboard radio scan for the bike and advertise at the same time, which Gymnasticon avoids by default on the Zero 2 W; use it only on the Bookworm image, and remove it if Bluetooth drops mid-ride.
- While a bike is connected, Gymnasticon resumes advertising automatically when the app or watch disconnects, so a watch can leave and reconnect without restarting the service.
- For adapters chosen automatically, radio roles follow the hardware: a USB adapter that appears after boot (or after the app has started) becomes the advertising radio, removed/replaced adapters are re-evaluated, and a failed advertising output is retried/recreated while the ride continues so plugging a dongle in later does not require a reboot. Explicit `serverAdapter`/`serverAdapters` settings and `bleMultiOutput: false` keep roles pinned. Mid-ride adapter hotplug probing is throttled to once every 60 seconds to avoid blocking the event loop. A dongle that enumerates after startup is used for advertising without a reboot, but the startup-time `multiAdapter` decision is not recomputed: heart-rate gating and the automatic BLE HR scan stay in single-adapter mode until the service is restarted.
- A pause keeps the connection: after `bikeReceiveTimeout` seconds without telemetry the outputs report zero; after `bikeDisconnectTimeout` seconds the bike is treated as lost and Gymnasticon starts reconnecting it. Once the bike is lost, the app or watch stays connected for `serverReconnectGrace` seconds while Gymnasticon rediscovers the bike (so receivers can remain connected for up to the sum of the two timeouts, 120 seconds by default).
- ANT+ uses a separate USB ANT+ stick and does not consume a Bluetooth adapter.

On single-adapter Pi Zero / Zero W systems, power/cadence/speed output still works. In auto mode the BLE Heart Rate service (`0x180D`) is not advertised on a single adapter, even with a Keiser or FTMS bike, so Garmin Edge and similar devices keep pairing as power/cadence sensors; if you see the bridge offered only as a heart-rate sensor, set `heartRateEnabled: false`. Explicit HR configuration (`heartRateEnabled: true`, a non-empty `heartRateDevice`, `heartRateSource: "sensor"`, or `heartRateSource: "bike"` on a Keiser/FTMS bike) exposes BLE HR from startup; strap riders who want BLE HR should set `heartRateEnabled: true`. In auto mode the ANT+ HRM channel opens lazily on the first valid heart rate above 0 and stays open until ANT+ stops. The USB ANT+ stick only broadcasts outputs; Gymnasticon does not receive heart rate from ANT+. External BLE heart-rate scanning is disabled by default on a single adapter to avoid unstable scan/advertise switching; set `heartRateEnabled: true` or configure `heartRateDevice` to force it on.

## Development

This project intentionally targets Node.js 14.21.3 because Raspberry Pi Zero / Zero W support depends on ARMv6-compatible native modules. The repository includes an `.nvmrc`, and `npm install` rejects unsupported Node versions unless `GYMNASTICON_ALLOW_UNSUPPORTED_NODE=1` is set.

```bash
nvm use
npm install
npm test
node node_modules/eslint/bin/eslint.js . --ignore-pattern node_modules --ignore-pattern deploy/pi-sdcard/pi-gen
```

For local simulation without bike hardware:

```bash
npm run dev
```

## Documentation

- [Troubleshooting](docs/troubleshooting.md)
- [Windows development setup](docs/windows-dev-setup.md)
- [Build a Raspberry Pi image](docs/build-sd-image.md)

## Project Lineage

Gymnasticon V2 builds on the original [ptx2/gymnasticon](https://github.com/ptx2/gymnasticon) project and the research documented at [ptx2.net](https://ptx2.net/posts/unbricking-a-bike-with-a-raspberry-pi/). This fork focuses on modern Raspberry Pi images, more robust Bluetooth adapter handling, additional bike profiles, and a cleaner install path.

## License

Gymnasticon V2 is source-available under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE): MIT-style terms for everyone except Anthropic, PBC and its affiliates. Portions derived from the original [ptx2/gymnasticon](https://github.com/ptx2/gymnasticon) project remain under the MIT License; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
