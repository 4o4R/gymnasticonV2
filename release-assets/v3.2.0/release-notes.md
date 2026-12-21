Gymnasticon v3.2.0 adds a generic FTMS bike profile and fixes single-radio and newer-kernel Bluetooth problems.

- **Generic FTMS bike profile.** New `ftms` profile for bikes that speak the standard Bluetooth Fitness Machine Service (Indoor Bike Data). iConsole+ consoles such as the Abilica SP900 are recognised by autodetect; for other FTMS bikes set `"bike": "ftms"` (optionally pin one with `ftmsAddress`). `ftmsIdleTimeout` releases an idle bike so its console can sleep, and `ftmsConsoleSleep` says how long that console stays awake after release.
- **Garmin pairing.** The sensor is now advertised with a Complete Local Name (and the name is also in the advertisement itself when it fits), so Garmin devices list and pair with it.
- **Linux 6.9+ Bluetooth.** The HCI socket filter is padded to the kernel's 16-byte struct. Newer kernels reject the 14-byte filter noble and bleno sent, leaving Bluetooth in state `unknown` with no devices found.
- **Shared radio (multi-role).** bleno no longer adopts the bike's connection as its main link, so a watch disconnect still resumes advertising; peer ATT requests on bike links are answered (an MTU exchange no longer times out); and links noble has lost track of are closed before the next bike scan so the bike doesn't stay connected and silent.
- **Single-radio link tuning.** Bike and heart-rate links request a 30-50 ms connection interval instead of 7.5-15 ms, and the watch link is asked for a 4 s supervision timeout, so the controller keeps the watch connection while the bike is connected. Link parameters, answers and disconnect reasons are logged as `[ble-link]` lines.
- **Monotonic timing for health checks.** The health monitor and advertising-stall check use the monotonic clock, so an NTP clock step no longer triggers a false staleness or restart.
- **Installer.** The manual installer downloads Node.js from nodejs.org and checks it against SHASUMS256.txt, because NodeSource's Node 14 setup key is stale on current Raspberry Pi OS images.

Thanks to chrispz for [pull requests #14-#19](https://github.com/4o4R/gymnasticonV2/pulls?q=is%3Apr+author%3Achrispz) and the generic FTMS profile ([#20](https://github.com/4o4R/gymnasticonV2/issues/20)), developed and tested on a Pi 4 with a single radio (BlueZ 5.66, kernel 6.12), an Abilica SP900 bike and a Garmin.

Includes modern Bookworm and legacy Buster Raspberry Pi images, the npm package, and SHA256 checksums. Node.js **14.21.3** remains required.

[Changes since v3.1.1](https://github.com/4o4R/gymnasticonV2/compare/v3.1.1...v3.2.0)