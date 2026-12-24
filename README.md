<p align="center">
  <img src="docs/gymnasticon.jpg" alt="Gymnasticon" width="220">
</p>

<h3 align="center">Connect your indoor bike to Zwift, Garmin and other fitness apps</h3>

<p align="center">
  <a href="https://github.com/4o4R/gymnasticonV2/releases/latest"><img src="https://img.shields.io/github/v/release/4o4R/gymnasticonV2?label=download&color=2ea44f" alt="Download the latest release"></a>
</p>

Gymnasticon runs on a small Raspberry Pi computer next to your bike. It reads power, cadence and speed from the bike and sends them out as standard Bluetooth and ANT+ sensors, the same kind a power meter uses. Your apps, watch and bike computer pair with it like any other sensor.

**There is nothing to configure.** Put the card in the Pi, switch it on and start pedalling: Gymnasticon finds your bike by itself.

It works with Zwift, TrainerRoad, Rouvy, FulGaz, mPaceline, Apple Watch, Garmin watches and bike computers, Wahoo ELEMNT computers, and anything else that pairs with standard cycling sensors. Rides can reach Strava too. See [Works with](#works-with) for watches, bike computers and accessories.

![Bike → Raspberry Pi running Gymnasticon → apps and devices](docs/diagram.png)

## Works with

If a device or app can pair with a standard Bluetooth or ANT+ cycling power meter or speed/cadence sensor, it should work with Gymnasticon. We haven't tested every model below; the lists follow each maker's published sensor support. If yours works, or doesn't, please [open an issue](https://github.com/4o4R/gymnasticonV2/issues) and tell us.

### Watches

| Watch | See bike power and cadence on the watch | Share the watch's heart rate over Bluetooth |
| --- | --- | --- |
| **Apple Watch** (watchOS 10 or later) | Yes, over Bluetooth, in cycling workouts | With an iPhone app; see [Heart rate](#heart-rate) |
| **Garmin** Fenix, Epix, Forerunner and others | Yes, over ANT+ or Bluetooth on models that support power meters | Yes, on models that can broadcast over Bluetooth |
| **COROS** Pace, Apex, Vertix, Nomad | Yes; many current models are Bluetooth only | Yes, but not while the watch is paired with other sensors |
| **Polar** Vantage, Grit X, Pacer and others | Yes, on models that support cycling power sensors | On models that can share heart rate over Bluetooth |
| **Suunto** Race, Vertical | Yes; pair it as a power pod | On models that can share heart rate over Bluetooth |
| **Amazfit** Balance, Cheetah, T-Rex | On some models, through a mini app from the Zepp app | On models that can share heart rate over Bluetooth |
| **Samsung Galaxy Watch** | Not on the watch; pair with Samsung Health on the phone instead | Needs an app that broadcasts heart rate |
| **Google Pixel Watch**, **Fitbit Charge 6** | No built-in way that we know of | May work: Pixel Watch 2 or later and Charge 6 can share heart rate, but may ask for a PIN or secure pairing |
| **WHOOP** band | No screen | Yes; turn on **Broadcast Heart Rate** in the WHOOP app |

For heart rate, pair the watch straight to your app or fan. It doesn't need to go through Gymnasticon.

**Pairing an Apple Watch:** start pedalling, then on the watch open **Settings → Bluetooth** and choose **GymnasticonV2** under **Health Devices**. After that it connects by itself when you start a cycling workout, and power and cadence appear in the workout. No ANT+ stick is needed, but the watch uses one Bluetooth connection, so see [Connecting two apps or devices at once](#connecting-two-apps-or-devices-at-once) if you also ride with Zwift.

### Bike computers and accessories

| Device | How it connects |
| --- | --- |
| Garmin Edge, Wahoo ELEMNT, Hammerhead Karoo | ANT+ (with a USB stick in the Pi) or Bluetooth |
| Wahoo KICKR HEADWIND fan | ANT+, or straight to your watch's heart rate; see [the setup below](#garmin-watch--wahoo-kickr-headwind) |
| Bluetooth heart-rate straps and armbands, such as Wahoo TICKR, Polar H10 or Garmin HRM-Dual | Pair them straight to your app, watch or bike computer |

### Strava

Gymnasticon doesn't upload to Strava itself. Record the ride in something that does:

- **A training app or bike computer:** connect Zwift, TrainerRoad, Rouvy, Garmin Connect, Wahoo or COROS to your Strava account, and rides with power and cadence upload when you finish.
- **Apple Watch:** record the ride in Apple's Workout app, then import it in the Strava phone app within 30 days. Power and cadence come across too (needs iOS 17, watchOS 10 and a current Strava app).
- **The Strava phone app on its own:** it pairs with Bluetooth heart-rate monitors only, not power or cadence. Strava suggests recording those with the Wahoo Fitness app, which can upload to Strava.

### Not supported yet

These could be added, but aren't there today:

- **Uploading straight to Strava.** Use one of the [routes above](#strava) instead.
- **Receiving heart rate over ANT+.** Pair an ANT+ strap straight to your watch or bike computer instead. Heart rate from some bike consoles already works, and is sent out over ANT+.
- **Appearing as a smart trainer over Bluetooth (FTMS)**, for apps that only accept trainers. With an ANT+ stick, Gymnasticon already appears as an ANT+ smart trainer (FE-C). It sends your numbers but can't change the bike's resistance.

If one matters to you, [open an issue](https://github.com/4o4R/gymnasticonV2/issues), or send a pull request. Apple GymKit's tap-to-pair is only for certified gym equipment, so we don't expect to support it. An Apple Watch can still show power and cadence by [pairing over Bluetooth](#watches).

## What you need

- **A supported bike** (see the list below).
- **A Raspberry Pi** and a microSD card (8 GB or larger).
- **Optional: a USB ANT+ stick**, to connect Garmin and other ANT+ devices, or a fan such as the Wahoo KICKR HEADWIND.
- **Optional: a USB Bluetooth adapter**, to connect two apps or devices at once.

| Your Raspberry Pi | What to install |
| --- | --- |
| Pi Zero 2 W, Pi 3, Pi 4, Pi 400, Compute Module | The **modern** image |
| Pi Zero or Pi Zero W | The **legacy** image, plus a USB Bluetooth adapter |
| Pi 5 | Raspberry Pi OS, then the [installer](#install-on-raspberry-pi-os) |

## Supported bikes

| Bike | Found automatically? | Notes |
| --- | --- | --- |
| Keiser M3i, M3i-TBT, M3iX | Yes | Also sends heart rate when the console shows it from a chest strap. |
| Schwinn IC4 | Yes | |
| Schwinn IC8, Bowflex C6 | Yes | Uses the bike's own power reading when it has one, otherwise estimates power from cadence and resistance. |
| Flywheel Home Bike | Yes | |
| Peloton Bike, Bike+ | Yes, once a free app is on the Peloton tablet | No cable needed; see [Peloton](#peloton). Not yet confirmed on a real bike. Needs a version newer than 3.5.6. |
| Bikes with an iConsole+ console, such as the Abilica SP900 | Yes | |
| Life Fitness IC5 | Yes | Sends power only if the console provides it. Not yet confirmed on a real bike. |
| Schwinn 290 recumbent | Yes | Not yet confirmed on a real bike. |
| Other bikes that use the Bluetooth fitness machine standard (FTMS) | Yes | Many newer bikes use this standard. If several are nearby, the closest is used. Needs a version newer than 3.5.6. |

### Good to know about specific bikes

- **Several of the same bike in one room**, such as a studio: see [Settings for technical users](#settings) to tie each Pi to one bike.
- **Keiser:** speed is worked out from distance, which the console only updates every 0.1 km or 0.1 mile, so it is an average. Gear, calories and ride time appear in the log but are not sent to apps.
- **FTMS and iConsole+ bikes:** after 10 minutes without pedalling, Gymnasticon lets go of the bike so its console can sleep, and reconnects when you ride again.
- **Untested bikes (IC5, Schwinn 290):** if you own one, a log from a ride helps us confirm support. Please open an issue.

### Peloton

A Peloton keeps its power and cadence to its own tablet, so the tablet needs an app to share them. [Grupetto](https://github.com/doudar/grupetto) is free, supports the Bike and Bike+, and sends your numbers over Bluetooth. Nothing on the bike is changed and there is no cable.

1. On a Windows, Mac or Linux computer, use [OpenPelo](https://github.com/doudar/openpelo) to install Grupetto on the Peloton tablet, following [Grupetto's instructions](https://github.com/doudar/grupetto#installation).
2. Open Grupetto on the tablet and start pedalling. Gymnasticon finds it by itself.

Before you start:

- Grupetto's instructions begin with a **factory reset of the tablet**, so you will need to sign in to Peloton again.
- Peloton does not support this, and one of its updates could stop it working. Grupetto is a separate project, not ours.
- Grupetto can also send to apps such as Zwift directly. Gymnasticon is useful when you want ANT+ for a Garmin, or more devices connected.
- We have checked this against Grupetto's published data format, but not yet on a real Peloton. If you try it, please [tell us how it went](https://github.com/4o4R/gymnasticonV2/issues).

## Set up with a ready-made image

1. **Download** the image for your Pi from the [latest release](https://github.com/4o4R/gymnasticonV2/releases/latest): `Gymnasticon-modern-….img.xz` or `Gymnasticon-legacy-….img.xz`.
2. **Write it to the microSD card** with [Raspberry Pi Imager](https://www.raspberrypi.com/software/) (choose **Use custom**) or balenaEtcher.
3. **Optional: set up Wi-Fi.** You only need Wi-Fi to log in to the Pi from another computer; riding works without it. Open the `bootfs` drive on the card, copy `gymnasticon-wifi.env.example` to `gymnasticon-wifi.env`, and fill in your country code, network name and password.
4. **Put the card in the Pi and switch it on.** The first time, it restarts once by itself to finish setting up.
5. **Start pedalling**, then choose **GymnasticonV2** in your app or on your watch.

> [!TIP]
> You can stop and come back without pairing again. See [Taking a break](#taking-a-break).

<details>
<summary>Check the download (optional)</summary>

Each image has a `.sha256` file in the release. In the folder with both files, run:

```bash
sha256sum -c Gymnasticon-*-*.img.xz.sha256
```

On macOS, use `shasum -a 256 -c Gymnasticon-*-*.img.xz.sha256`.

</details>

<details>
<summary>Turn on SSH (optional)</summary>

The image has no default password, and SSH is off. To log in remotely, copy `gymnasticon-ssh.env.example` to `gymnasticon-ssh.env` on the `bootfs` drive, set `SSH_ENABLE=1`, and add either `SSH_AUTHORIZED_KEY` or `SSH_PASSWORD`.

</details>

## Pair your apps and devices

- **Apps** (Zwift, TrainerRoad, Rouvy and others): on the pairing screen, choose **GymnasticonV2** for power and cadence.
- **Garmin, Wahoo and other bike computers:** with an ANT+ stick in the Pi, pair its ANT+ power and speed/cadence sensors. Without a stick, pair over Bluetooth.

### Connecting two apps or devices at once

Each Bluetooth adapter takes one app or device at a time. To use two at once (say Zwift and a watch), either connect one of them over ANT+, or add a USB Bluetooth adapter. A Pi 3, Pi 4, Pi 400 or Compute Module then accepts a connection on both adapters automatically.

On a Pi Zero 2 W, the built-in radio talks to the bike, so only the USB adapter takes an app. Use ANT+ for a second device.

A USB Bluetooth adapter plugged in or removed while Gymnasticon runs is picked up within about a minute, without a restart.

### Garmin watch + Wahoo KICKR HEADWIND

1. On the watch, turn on heart-rate broadcast (**Broadcast During Activity**).
2. Pair the fan to the watch's heart rate. Keep the Pi a few metres away while you do this, so the fan pairs with the watch and not the Pi.
3. On the watch, pair only the Pi's ANT+ **power** and **speed/cadence** sensors. Skip its heart-rate and trainer sensors.

## Heart rate

Pair your heart-rate strap or watch **straight to your app, watch or bike computer**, the way you normally would. It works alongside Gymnasticon.

If your bike console shows heart rate from a chest strap (Keiser and some FTMS bikes), Gymnasticon also sends it over ANT+ automatically.

**Apple Watch:** the watch only shares heart rate over Bluetooth during a workout, and mainly with gym equipment that supports Apple GymKit. For other apps, use an iPhone app that re-broadcasts your watch's heart rate, such as HeartCast, BlueHeart or Echo Heart Rate, and pair your training app with that.

## Taking a break

Stop whenever you like. After 10 seconds without pedalling your numbers drop to zero, but apps and watches stay connected. After about 2 minutes away, they disconnect. When you come back, just start pedalling: Gymnasticon finds the bike again by itself, and your apps can reconnect.

If an app or watch drops out in the middle of a ride, it can reconnect straight away.

## Other ways to install

### Install on Raspberry Pi OS

For a Pi 5, or a Pi that already runs Raspberry Pi OS (Bookworm):

```bash
curl -sSL https://raw.githubusercontent.com/4o4R/gymnasticonV2/main/deploy/install.sh | bash
```

The installer sets up everything Gymnasticon needs and starts it automatically at boot. You can run it again later to update; it keeps your `/etc/gymnasticon.json`.

```bash
sudo systemctl status gymnasticon   # is it running?
journalctl -u gymnasticon -f        # watch the log
sudo nano /etc/gymnasticon.json     # change settings
sudo systemctl restart gymnasticon  # apply them
```

### Manual install on Linux

<details>
<summary>Step-by-step commands, for development machines or other Linux computers</summary>

You need Node.js 14.21.3 (newer versions are not supported because of the Pi Zero), a Bluetooth adapter, and an ANT+ stick if you want ANT+.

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

</details>

### Build your own image

See [Build the SD image](docs/build-sd-image.md).

## Something not working?

See [Troubleshooting](docs/troubleshooting.md). To watch what Gymnasticon is doing, log in to the Pi and run `journalctl -u gymnasticon -f`.

<a id="settings"></a>

## Settings for technical users

**You can skip this section.** Gymnasticon works without any settings; these are for unusual setups and fine-tuning. To change one:

- **Ready-made image:** put the card in your computer and create a file named `gymnasticon.json` on the `bootfs` drive. The Pi copies it into place every time it starts.
- **Installed with the installer:** edit `/etc/gymnasticon.json`, then run `sudo systemctl restart gymnasticon`.

The file only needs the settings you want to change. For example, to report 5% less power and pass on a Bluetooth heart-rate strap:

```json
{
  "powerScale": 0.95,
  "heartRateEnabled": true
}
```

If the file has a mistake, Gymnasticon logs a warning and uses the defaults instead of stopping.

<details>
<summary>All settings</summary>

| Setting | What it does |
| --- | --- |
| `bike` | Bike profile: `autodetect` (default, finds every supported bike), `keiser`, `flywheel`, `peloton`, `ic4`, `ic5`, `ic8`, `ftms`, or `bot` (a simulated bike for testing). |
| `defaultBike` | Profile to use when autodetect finds nothing (default `keiser`). |
| `keiserEquipmentId` / `keiserAddress` | Use only one Keiser bike, chosen by the equipment ID on its console (0–200) or by its Bluetooth address. The ID keeps working if the address changes. Consoles all start with ID 0, so give each one its own ID. |
| `ftmsAddress` / `ic4Address` / `ic5Address` / `ic8Address` | Use only the bike with this Bluetooth address. Useful when several are nearby. |
| `ftmsIdleTimeout` | Seconds without pedalling before an FTMS bike is released so its console can sleep (default 600; `0` = never). |
| `ftmsConsoleSleep` | Seconds to wait for the console to sleep before reconnecting (default 240). |
| `serverName` | Name shown in apps (default `GymnasticonV2`). |
| `powerScale` / `powerOffset` | Adjust power: reported watts = bike watts × scale + offset (defaults 1 and 0). |
| `powerSmoothing` | Power smoothing from `0` (off) to just under `1` (default `0.8`). Higher is steadier but slower to react. |
| `speedFallback` | Settings for estimating speed from cadence when the bike reports no speed: `circumferenceM`, `gearFactor`, `min`, `max`. `circumferenceM` is also the wheel size for a Bluetooth speed sensor. |
| `bikeReceiveTimeout` | Seconds without bike data before numbers drop to zero (default 10; `0` = never). |
| `bikeDisconnectTimeout` | Seconds without bike data before reconnecting to the bike (default 60; `0` = never). |
| `serverReconnectGrace` | Seconds apps stay connected while the bike reconnects (default 60; `0` = disconnect right away). |
| `heartRateEnabled` / `heartRateDevice` | See [Heart-rate options](#heart-rate-options). |
| `heartRateSource` | `auto` (default: a Bluetooth strap first, then the console), `bike` (console only) or `sensor` (Bluetooth strap only). |
| `heartRateAdapter` | Bluetooth adapter to use for the strap, for example `hci1`. |
| `antAuto` / `antEnabled` | ANT+ starts automatically when a stick is plugged in (`antAuto`, on by default). `antEnabled` turns it on or off explicitly. |
| `antHrmEnabled` / `antFeCEnabled` / `antSplitSpeedCadenceEnabled` | Extra ANT+ sensors, all on by default: heart rate, smart-trainer data (FE-C; it never changes resistance), and separate speed and cadence sensors. Set one to `false` to hide it. |
| `antDeviceId` | ANT+ device number for the power sensor (default 21234). The other ANT+ sensors use the numbers after it. |
| `bikeAdapter` | Bluetooth adapter that connects to the bike, for example `hci0`. |
| `serverAdapter` / `serverAdapters` | Bluetooth adapter(s) your apps connect to. See [Connecting two apps or devices at once](#connecting-two-apps-or-devices-at-once). |
| `bleMultiOutput` | Let apps connect through more than one Bluetooth adapter when possible (automatic by default). |
| `speedSensorEnabled` / `speedSensorName` | Use a Bluetooth wheel-speed sensor when the bike reports no speed (off by default). The name narrows the search. |
| `cadenceSensorEnabled` / `cadenceSensorName` | Use a Bluetooth cadence sensor when the bike reports no cadence (off by default). |
| `sensorConnectTimeout` | Seconds to search for a Bluetooth sensor before retrying (default 8). |

</details>

### Heart-rate options

Out of the box, Gymnasticon does not appear as a Bluetooth heart-rate sensor or look for straps. This stops Garmin bike computers from mistaking the Pi for a strap, and avoids showing heart rate twice.

| What you want | Setting |
| --- | --- |
| Your watch broadcasts heart rate, or you don't use heart rate | Nothing |
| Console chest-strap heart rate in a Bluetooth-only app, such as Zwift on Apple TV or iPad | `"heartRateSource": "bike"` |
| Pass on heart rate from a Bluetooth strap or watch | `"heartRateEnabled": true` |
| Pass on heart rate from one particular strap | `"heartRateDevice": "TICKR"` (any part of its name) |
| No heart rate at all | `"heartRateEnabled": false` |

- Passing on a Bluetooth strap works best with a second USB Bluetooth adapter. With only one, a single radio has to find the bike and the strap and talk to your apps.
- Gymnasticon cannot receive heart rate over ANT+. The ANT+ stick only sends.

### Two Bluetooth apps on a Pi Zero 2 W

To accept an app on both adapters, add `"serverAdapters": ["hci1", "hci0"]`. The built-in radio then does two jobs at once, which can make Bluetooth drop on the Zero 2 W, so use it only on the modern image and remove it if Bluetooth drops mid-ride.

### Peloton with a cable instead of an app

<details>
<summary>For people comfortable with wiring</summary>

The Pi can also read the original Peloton Bike (not the Bike+) through the wire between the bike and its tablet. This takes a USB-to-serial (RS232) adapter and 3.5 mm cables with some custom wiring; an ordinary USB cable won't work. Gymnasticon finds the adapter by itself. See the [parts and wiring instructions](https://github.com/ptx2/gymnasticon/pull/12#issuecomment-696345309) from the original project.

</details>

### More details

<details>
<summary>Where settings live on the image</summary>

- On the running Pi, the `bootfs` drive is `/boot/firmware` (modern image) or `/boot` (legacy image). It is read-only while the Pi runs, so edit it from another computer.
- If `bootfs/gymnasticon.json` exists, it replaces `/etc/gymnasticon.json` at every start. Delete it from `bootfs` if you would rather edit `/etc/gymnasticon.json` on the Pi.
- The image protects its system drive by making it read-only, so changes made on the running Pi are lost at restart. Run `sudo overctl -w` to make the next start writable and `sudo overctl -r` to make it read-only again. To keep the system writable from the start, create an empty file named `no_read_only` on `bootfs` before the first start.

</details>

<details>
<summary>Everything Gymnasticon sends</summary>

- **Bluetooth:** Cycling Power, Cycling Speed and Cadence, and Heart Rate (only when heart rate is set up; see [Heart-rate options](#heart-rate-options)).
- **ANT+, with a USB stick:** Bicycle Power, Speed and Cadence, separate Bike Speed and Bike Cadence sensors, a smart-trainer (FE-C) sensor that reports data but never changes resistance, and Heart Rate when there is heart rate to send.

</details>

## For developers

Gymnasticon targets Node.js 14.21.3, because Pi Zero support depends on native modules built for its older processor. The repository includes an `.nvmrc`, and `npm install` refuses other Node versions unless `GYMNASTICON_ALLOW_UNSUPPORTED_NODE=1` is set.

```bash
nvm use
npm install
npm test
npm run lint
npm run dev    # simulated bike, no hardware needed
```

More guides: [Windows development setup](docs/windows-dev-setup.md) · [Build a Raspberry Pi image](docs/build-sd-image.md)

## Credits

Gymnasticon V2 builds on the original [ptx2/gymnasticon](https://github.com/ptx2/gymnasticon) project and the research at [ptx2.net](https://ptx2.net/posts/unbricking-a-bike-with-a-raspberry-pi/). This version adds ready-made images for current Raspberry Pis, more bikes, ANT+ output and sturdier Bluetooth handling.

Gymnasticon is not affiliated with Zwift, Strava, Peloton, Garmin, Wahoo, Apple, or any of the other companies or bike makers listed here.

## License

Gymnasticon V2 is source-available under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE): MIT-style terms for everyone except Anthropic, PBC and its affiliates. Portions derived from the original [ptx2/gymnasticon](https://github.com/ptx2/gymnasticon) project remain under the MIT License; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
