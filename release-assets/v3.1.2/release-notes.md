Gymnasticon v3.1.2 fixes shared-radio and newer-kernel Bluetooth problems reported on a single-radio Pi setup.

- **Garmin pairing.** The sensor is now advertised with a Complete Local Name (and the name is also in the advertisement itself when it fits), so Garmin devices list and pair with it.
- **Linux 6.9+ Bluetooth.** The HCI socket filter is padded to the kernel's 16-byte struct. Newer kernels reject the 14-byte filter noble and bleno sent, leaving Bluetooth in state `unknown` with no devices found.
- **Shared radio (multi-role).** bleno no longer adopts the bike's connection as its main link, so a watch disconnect still resumes advertising; peer ATT requests on bike links are answered (an MTU exchange no longer times out); and links noble has lost track of are closed before the next bike scan so the bike doesn't stay connected and silent.
- **Monotonic timing for health checks.** The health monitor and advertising-stall check use the monotonic clock, so an NTP clock step no longer triggers a false staleness or restart.

Thanks to chrispz for [pull requests #14–#19](https://github.com/4o4R/gymnasticonV2/pulls?q=is%3Apr+author%3Achrispz), developed and tested on a Pi 4 with a single radio (BlueZ 5.66, kernel 6.12), an Abilica SP900 bike and a Garmin.

Includes modern Bookworm and legacy Buster Raspberry Pi images, the npm package, and SHA256 checksums. Node.js **14.21.3** remains required.

[Changes since v3.1.1](https://github.com/4o4R/gymnasticonV2/compare/v3.1.1...v3.1.2)