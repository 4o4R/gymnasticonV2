Gymnasticon now finds more bikes by itself, including a Peloton without a cable. There is nothing to configure.

## What's new

- **More bikes just work.** Any bike that uses the standard Bluetooth fitness machine format (FTMS) is found automatically. You no longer need to add `"bike": "ftms"`.
- **Peloton Bike and Bike+, no cable.** Install the free [Grupetto](https://github.com/doudar/grupetto) app on the Peloton tablet, and Gymnasticon finds it by itself. Its instructions start with a factory reset of the tablet, so read the [Peloton steps](https://github.com/4o4R/gymnasticonV2#peloton) first.
- **It won't get stuck on the wrong bike.** Bikes Gymnasticon knows by name, such as Keiser and Schwinn, always go first. If it picks another bike and nobody pedals for 3 minutes, it lets go and looks again.
- **Fixed:** some bikes could be mistaken for a Schwinn IC8 when their name arrived late.

> [!NOTE]
> The Peloton connection has been checked against Grupetto's published data format, but not yet on a real bike. If you try it, please [tell us how it went](https://github.com/4o4R/gymnasticonV2/issues).

## Do I need to change anything?

No. If you already have settings, they keep working.

Full details are in the [changelog](https://github.com/4o4R/gymnasticonV2/blob/v3.5.7/CHANGELOG.md) and the [list of changes since v3.5.6](https://github.com/4o4R/gymnasticonV2/compare/v3.5.6...v3.5.7).

## Downloads

| File | For |
| --- | --- |
| `Gymnasticon-modern-v3.5.7.img.xz` | Pi Zero 2 W, Pi 3, Pi 4, Pi 400, Compute Module |
| `Gymnasticon-legacy-v3.5.7.img.xz` | Pi Zero and Pi Zero W (with a USB Bluetooth adapter) |
| `4o4r-gymnasticon-3.5.7.tgz` | Manual installs |

Each file has a matching `.sha256` checksum. Setup steps are in the [README](https://github.com/4o4R/gymnasticonV2#set-up-with-a-ready-made-image).

Tested: 3,376 automated checks pass on Node.js 14.21.3 and 22, and all 21 deployment checks pass.
