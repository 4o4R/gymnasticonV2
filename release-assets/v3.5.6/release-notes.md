Heart rate now works the same on every Pi, and most riders don't need any heart-rate settings.

## What changed

With no heart-rate settings, Gymnasticon no longer shows up as a Bluetooth heart-rate sensor or searches for Bluetooth heart-rate straps, whether your Pi has one Bluetooth adapter or two. Heart rate from a Keiser or FTMS console chest strap is still sent over ANT+ automatically.

**Why:** a Bluetooth heart-rate sensor reading 0 made some Garmin bike computers treat the Pi as a heart-rate strap (#21). It also made heart rate show up twice for riders whose watch already broadcasts it.

## Do I need to change anything?

Probably not. If you used heart rate on a Pi with two Bluetooth adapters, you may need one line in `gymnasticon.json`:

| You want | Add |
| --- | --- |
| Heart rate from a Bluetooth strap or watch | `"heartRateEnabled": true` |
| Console chest-strap heart rate in a Bluetooth-only app, such as Zwift on Apple TV or iPad | `"heartRateSource": "bike"` |

## Also new since v3.5.2

- **v3.5.5:** ANT+ is more reliable. A garbled message no longer resets the stick, a stuck start is retried, and a brief USB hiccup no longer looks like an unplugged stick. Clearer logs while waiting for the bike.
- **v3.5.4:** the ANT+ heart-rate and power sensors now report their maker and model to watches. Keiser workout-summary screens are no longer sent as live numbers.
- **v3.5.3:** Garmin Edge computers no longer mistake a single-adapter Pi for a heart-rate strap (#21). Connection fixes for Keiser, IC8, Flywheel, FTMS and Peloton bikes and for Garmin devices, plus settings and image fixes.

Full details are in the [changelog](https://github.com/4o4R/gymnasticonV2/blob/v3.5.6/CHANGELOG.md) and the [list of changes since v3.5.2](https://github.com/4o4R/gymnasticonV2/compare/v3.5.2...v3.5.6).

## Downloads

| File | For |
| --- | --- |
| `Gymnasticon-modern-v3.5.6.img.xz` | Pi Zero 2 W, Pi 3, Pi 4, Pi 400, Compute Module |
| `Gymnasticon-legacy-v3.5.6.img.xz` | Pi Zero and Pi Zero W (with a USB Bluetooth adapter) |
| `4o4r-gymnasticon-3.5.6.tgz` | Manual installs |

Each file has a matching `.sha256` checksum. Setup steps are in the [README](https://github.com/4o4R/gymnasticonV2#set-up-with-a-ready-made-image).

Tested: 3,338 automated checks pass on Node.js 14.21.3 and 22, and all 21 deployment checks pass.
