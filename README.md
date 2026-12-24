<p align="center">
  <img src="docs/gymnasticon.jpg" alt="Gymnasticon" width="220">
</p>

<h3 align="center">Use your indoor bike with Zwift, Garmin, Apple Watch & more</h3>

<p align="center">
  <a href="https://github.com/4o4R/gymnasticonV2/releases/latest"><img src="https://img.shields.io/github/v/release/4o4R/gymnasticonV2?label=Download%20Latest&color=2ea44f" alt="Download the latest release"></a>
</p>

Gymnasticon turns a Raspberry Pi into a bridge for your indoor bike. It reads power, cadence, and speed from your bike and broadcasts them as standard Bluetooth and ANT+ cycling sensors—so training apps, watches, and bike computers see your bike just like a regular power meter.

Flash a microSD card, plug it into your Pi, power it on, and start pedaling. No configuration, Wi-Fi, or terminal required.

![Bike → Raspberry Pi running Gymnasticon → apps and devices](docs/diagram.png)

---

## Quick Start

### What you need
- A **supported indoor bike** (Keiser, Schwinn, Bowflex, Flywheel, Peloton, iConsole+, or any Bluetooth FTMS bike)
- A **Raspberry Pi** and an **8 GB+ microSD card**
- *Optional:* a **USB ANT+ stick** (for Garmin / ANT+ devices or a Wahoo KICKR HEADWIND fan)
- *Optional:* a **USB Bluetooth dongle** (required on original Pi Zero / Zero W, or if you want to connect two Bluetooth apps/devices at once)

### Setup in 4 steps

1. **Download the image** from the [latest release](https://github.com/4o4R/gymnasticonV2/releases/latest):
   - **Pi Zero 2 W, Pi 3, Pi 4, Pi 400, Compute Module:** `Gymnasticon-modern-….img.xz`
   - **Pi Zero / Pi Zero W:** `Gymnasticon-legacy-….img.xz` *(requires a USB Bluetooth dongle)*
   - **Pi 5:** install Raspberry Pi OS (Bookworm) and run the [one-line installer](#install-on-raspberry-pi-os) below
2. **Flash it to your microSD card** using [Raspberry Pi Imager](https://www.raspberrypi.com/software/) (**Choose OS → Use custom**) or [balenaEtcher](https://etcher.balena.io/).
3. **Put the card in your Pi and plug in power.** On the very first boot, the Pi restarts once automatically to finish setup—give it a minute.
4. **Start pedaling** to wake your bike, then open your app or watch and pair with **`GymnasticonV2`**.

That's it. Next time you ride, just hop on and pedal—Gymnasticon reconnects automatically.

<details>
<summary>Optional: Wi-Fi, SSH, and download checksums</summary>

You don't need Wi-Fi or SSH to ride. Only set these up if you want to log into the Pi over your network:

- **Wi-Fi:** Open the `bootfs` partition on the microSD card, copy `gymnasticon-wifi.env.example` to `gymnasticon-wifi.env`, and fill in your country code, network name, and password.
- **SSH:** Images ship with SSH disabled and no default password. Copy `gymnasticon-ssh.env.example` to `gymnasticon-ssh.env` on `bootfs`, set `SSH_ENABLE=1`, and add either `SSH_AUTHORIZED_KEY` or `SSH_PASSWORD`.
- **Verify download:** Each release includes a `.sha256` file. In the same folder, run `sha256sum -c Gymnasticon-*-*.img.xz.sha256` (Linux) or `shasum -a 256 -c Gymnasticon-*-*.img.xz.sha256` (macOS).

</details>

---

## Supported Bikes

Gymnasticon detects all of these automatically—no config needed:

| Bike | Notes |
| --- | --- |
| **Keiser** M3i, M3i-TBT, M3iX | Also forwards console chest-strap heart rate over ANT+. Speed is averaged from the console's 0.1 km/mi distance updates. |
| **Schwinn** IC4 | Full power and cadence over Bluetooth. |
| **Schwinn** IC8 / **Bowflex** C6 | Uses native power when available, or estimates power from cadence and resistance. |
| **Flywheel** Home Bike | Power and cadence over Bluetooth. |
| **iConsole+** (e.g. Abilica SP900) & **generic FTMS bikes** | Auto-detected (generic FTMS needs v3.5.7+). |
| **Peloton** Bike & Bike+ | Works wirelessly via the free [Grupetto](https://github.com/doudar/grupetto) app on the tablet (v3.5.7+; see Peloton setup below). |
| **Life Fitness** IC5 / **Schwinn** 290 | Supported via FTMS. |

<details>
<summary>Peloton setup (wireless via Grupetto, or serial cable)</summary>

**Wireless (Bike & Bike+):** Peloton keeps its power and cadence on its own tablet, so install the free [Grupetto](https://github.com/doudar/grupetto) app on the tablet using [OpenPelo](https://github.com/doudar/openpelo). Open Grupetto, start pedaling, and Gymnasticon picks it up automatically.

**Wired (original Peloton Bike only):** You can also read data from the cable between the bike and tablet using a USB-to-RS232 adapter and custom 3.5 mm wiring (a plain USB cable won't work). Gymnasticon detects the adapter automatically. See the [original wiring guide](https://github.com/ptx2/gymnasticon/pull/12#issuecomment-696345309).

</details>

---

## Apps, Watches & Accessories

Anything that pairs with a standard Bluetooth or ANT+ cycling power meter works out of the box—including **Zwift**, **TrainerRoad**, **Rouvy**, **FulGaz**, **mPaceline**, **Garmin** watches and Edge computers, **Wahoo ELEMNT**, **Hammerhead Karoo**, and **Apple Watch** (watchOS 10+).

- **Training apps:** On the pairing screen, pick **`GymnasticonV2`** for Power and Cadence.
- **Apple Watch (watchOS 10+):** Start pedaling, then on the watch go to **Settings → Bluetooth → Health Devices** and tap **`GymnasticonV2`**. After that, it connects automatically whenever you start a Cycling workout.
- **Garmin / Wahoo / Karoo:** With a USB ANT+ stick in the Pi, pair the ANT+ Power and Speed/Cadence sensors. Without a stick, pair **`GymnasticonV2`** over Bluetooth.
- **Heart rate:** Pair your heart-rate strap or watch **directly to your app, watch, or bike computer** as usual—it doesn't need to go through Gymnasticon. (For Apple Watch HR in apps like Zwift, use an iPhone bridge app like HeartCast, BlueHeart, or Echo Heart Rate.)
- **Connecting two devices at once (e.g. Zwift + a watch):** Each Bluetooth adapter handles one app/watch at a time. To connect two, either use ANT+ for one of them or plug in a second USB Bluetooth dongle (picked up automatically within ~1 minute on Pi 3/4/400/CM). On a Pi Zero 2 W, the built-in radio talks to the bike, so use ANT+ for a second device.

<details>
<summary>Watch compatibility and Garmin + Wahoo HEADWIND tips</summary>

### Watches
*Based on each manufacturer's published sensor support—if yours works or doesn't, [let us know](https://github.com/4o4R/gymnasticonV2/issues).*

| Watch | Bike power & cadence on watch | Broadcast watch HR over Bluetooth |
| --- | --- | --- |
| **Apple Watch** (watchOS 10+) | Yes (Bluetooth, Cycling workout) | Via iPhone bridge app (HeartCast, BlueHeart, Echo) |
| **Garmin** (Fenix, Epix, Forerunner, etc.) | Yes (ANT+ or Bluetooth on power-meter models) | Yes (models with BLE HR broadcast) |
| **COROS** (Pace, Apex, Vertix, Nomad) | Yes (mostly Bluetooth) | Yes (not while paired to other sensors) |
| **Polar** (Vantage, Grit X, Pacer, etc.) | Yes (power-meter models) | Yes (supported models) |
| **Suunto** (Race, Vertical) | Yes (pair as power pod) | Yes (supported models) |
| **Amazfit** (Balance, Cheetah, T-Rex) | Some models via Zepp mini app | Yes (supported models) |
| **Samsung Galaxy Watch** | Pair with Samsung Health on phone instead | Needs an HR broadcast app |
| **Pixel Watch / Fitbit Charge 6** | No built-in support known | Pixel Watch 2+ / Charge 6 may work (may prompt for PIN) |
| **WHOOP** | No screen | Yes (**Broadcast Heart Rate** in WHOOP app) |

### Garmin watch + Wahoo KICKR HEADWIND fan
1. On your Garmin watch, enable **Broadcast During Activity** for heart rate.
2. Pair the HEADWIND directly to your watch's heart rate (keep the Pi a few meters away while pairing so the fan doesn't grab the Pi instead).
3. On your watch, pair only the Pi's ANT+ **Power** and **Speed/Cadence** sensors (skip its HR and trainer sensors).

</details>

---

## Need Help?

Check the [Troubleshooting Guide](docs/troubleshooting.md). If you have SSH enabled, you can watch live logs with:

```bash
journalctl -u gymnasticon -f
```

---

## Other Install Methods

### Install on Raspberry Pi OS
For **Raspberry Pi 5**, or if you already have Raspberry Pi OS (Bookworm) running:

```bash
curl -sSL https://raw.githubusercontent.com/4o4R/gymnasticonV2/main/deploy/install.sh | bash
```

Re-running this command updates Gymnasticon while keeping your `/etc/gymnasticon.json`.

```bash
sudo systemctl status gymnasticon   # check status
journalctl -u gymnasticon -f        # live logs
sudo nano /etc/gymnasticon.json     # edit settings
sudo systemctl restart gymnasticon  # apply changes
```

<details>
<summary>Manual Linux install (dev machines or non-Pi Linux)</summary>

Requires **Node.js 14.21.3** (pinned for Pi Zero ARMv6 native module compatibility), a Bluetooth adapter, and an optional USB ANT+ stick.

```bash
sudo apt-get install -y bluetooth bluez libbluetooth-dev libudev-dev libusb-1.0-0-dev build-essential python3 pkg-config git curl ca-certificates usbutils

sudo git clone https://github.com/4o4R/gymnasticonV2.git /opt/gymnasticon
cd /opt/gymnasticon

# npm 6 (bundled with Node 14) ships node-gyp 5 internally; install node-gyp@9 first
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

</details>

---

## Advanced Settings (`gymnasticon.json`)

Most people never need to touch this. If you want to calibrate wattage, pin a specific bike in a multi-bike room, or forward a Bluetooth heart-rate strap:

- **Ready-made image:** create `gymnasticon.json` on the `bootfs` partition of the microSD card (copied into `/etc/gymnasticon.json` on every boot).
- **Installer:** edit `/etc/gymnasticon.json` and run `sudo systemctl restart gymnasticon`.

Include only the keys you want to change (typos/invalid values log a warning and fall back to defaults instead of crashing):

```json
{
  "powerScale": 0.95,
  "heartRateEnabled": true
}
```

<details>
<summary>Full configuration reference, heart-rate options, and read-only image details</summary>

### All settings

| Setting | Description |
| --- | --- |
| `bike` | `autodetect` (default), `keiser`, `flywheel`, `peloton`, `ic4`, `ic5`, `ic8`, `ftms`, or `bot` (simulator). |
| `defaultBike` | Fallback profile if autodetect finds nothing (default `keiser`). |
| `keiserEquipmentId` / `keiserAddress` | Pin one Keiser bike by console ID (0–200, survives MAC rotation) or MAC address. |
| `ftmsAddress` / `ic4Address` / `ic5Address` / `ic8Address` | Pin a specific bike by Bluetooth MAC address. |
| `ftmsIdleTimeout` / `ftmsConsoleSleep` | Idle seconds before releasing an FTMS bike so it can sleep (default `300`, `0` disables) and sleep wait before reconnecting (default `240`). |
| `serverName` | Bluetooth name shown in apps (default `GymnasticonV2`). |
| `powerScale` / `powerOffset` | Calibrate power: `reported = bike × scale + offset` (defaults `1`, `0`). |
| `powerSmoothing` | Exponential smoothing from `0` (off) to `< 1` (default `0.8`). Higher = steadier, slower to react. |
| `speedFallback` | `{ circumferenceM, gearFactor, min, max }` for cadence-based speed estimation (also wheel size for BLE speed sensors). |
| `bikeReceiveTimeout` | Seconds without bike data before reporting 0 (default `10`; `0` disables). |
| `bikeDisconnectTimeout` | Seconds without bike data before reconnecting to the bike (default `60`; `0` disables). |
| `serverReconnectGrace` | Seconds apps stay connected while the bike reconnects (default `60`; `0` drops immediately). |
| `heartRateEnabled` / `heartRateDevice` / `heartRateSource` / `heartRateAdapter` | Heart-rate rebroadcast controls (see below). `heartRateSource`: `auto`, `bike`, or `sensor`. |
| `antAuto` / `antEnabled` | Auto-start ANT+ when a USB stick is present (`antAuto`, default `true`) or force on/off (`antEnabled`). |
| `antHrmEnabled` / `antFeCEnabled` / `antSplitSpeedCadenceEnabled` | Additive ANT+ profiles (all `true` by default). Set any to `false` to hide it. |
| `antDeviceId` | Base ANT+ device ID for Power (default `21234`); extra profiles take sequential IDs. |
| `bikeAdapter` / `serverAdapter` / `serverAdapters` / `bleMultiOutput` | Pin Bluetooth adapter roles (e.g. `hci0`, `hci1`) or toggle multi-adapter mirroring. |
| `speedSensorEnabled` / `speedSensorName` | Opt into an external BLE CSC wheel speed sensor (off by default). |
| `cadenceSensorEnabled` / `cadenceSensorName` | Opt into an external BLE CSC crank cadence sensor (off by default). |
| `sensorConnectTimeout` | Scan window in seconds for enabled external BLE sensors before backing off (default `8`). |

### Heart-rate options
By default, Gymnasticon does not advertise a Bluetooth Heart Rate service or scan for straps—this prevents Garmin Edge units from misclassifying the Pi as a heart-rate-only sensor.

| Goal | Setting |
| --- | --- |
| Pair HR strap/watch directly to your app or bike computer | *(no setting needed)* |
| Forward console chest-strap HR to a BLE-only app (e.g. Apple TV / iPad) | `"heartRateSource": "bike"` |
| Forward a Bluetooth HR strap/watch through the Pi | `"heartRateEnabled": true` |
| Forward one specific BLE HR strap | `"heartRateDevice": "TICKR"` |
| Disable all HR output (BLE and ANT+) | `"heartRateEnabled": false` |

- Forwarding a BLE strap works best with a second USB Bluetooth adapter. The USB ANT+ stick is broadcast-only (cannot receive ANT+ HR).

### Image filesystem & services
- `bootfs` is mounted read-only at `/boot/firmware` (modern) or `/boot` (legacy). Edit it on another computer, and delete `bootfs/gymnasticon.json` if you prefer managing `/etc/gymnasticon.json` directly.
- The root filesystem uses a read-only overlay to protect the SD card. Use `sudo overctl -w` / `sudo overctl -r` to toggle writable mode across reboots, or place an empty `no_read_only` file on `bootfs` before first boot.
- **Outputs broadcast:** BLE Cycling Power, BLE Cycling Speed & Cadence, optional BLE Heart Rate; ANT+ Power, Combined Speed/Cadence, Split Speed & Split Cadence, telemetry-only FE-C trainer, and ANT+ Heart Rate (when an HR source is active).

</details>

---

## Development

Targets **Node.js 14.21.3** (`.nvmrc` included; set `GYMNASTICON_ALLOW_UNSUPPORTED_NODE=1` to bypass).

```bash
nvm use
npm install
npm test
npm run lint
npm run dev    # bot simulator, no bike needed
```

- [Windows development setup](docs/windows-dev-setup.md)
- [Build a Raspberry Pi SD image](docs/build-sd-image.md)

## Credits & License

Built on the original [ptx2/gymnasticon](https://github.com/ptx2/gymnasticon) project ([ptx2.net](https://ptx2.net/posts/unbricking-a-bike-with-a-raspberry-pi/)), adding ready-made images for modern Raspberry Pis, more bike profiles, ANT+ output, and improved Bluetooth recovery. Not affiliated with Zwift, Strava, Peloton, Garmin, Wahoo, Apple, or any listed bike manufacturer.

Source-available under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). Original `ptx2/gymnasticon` portions remain under the MIT License; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
