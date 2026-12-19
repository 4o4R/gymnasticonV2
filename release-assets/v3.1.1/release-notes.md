Gymnasticon v3.1.1 fixes a single-radio startup failure once a BLE link is open.

- **Bluetooth adapter detection.** Linux lists each open BLE connection in `/sys/class/bluetooth` as `hciN:handle` (for example `hci0:64`). These entries were counted as extra adapters, so after the bike connected Gymnasticon thought the adapters had changed, tried to start BLE advertising on the bogus adapter, failed with `Command Disallowed`, and tore down and retried. Adapter names must now match `hciN` exactly.

Thanks to chrispz for [pull request #13](https://github.com/4o4R/gymnasticonV2/pull/13), reported and tested on a Pi 4 with a single radio (BlueZ 5.66, kernel 6.12).

Includes modern Bookworm and legacy Buster Raspberry Pi images, the npm package, and SHA256 checksums. Node.js **14.21.3** remains required.

[Changes since v3.1.0](https://github.com/4o4R/gymnasticonV2/compare/v3.1.0...v3.1.1)