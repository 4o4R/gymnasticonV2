Gymnasticon v3.5.6 makes heart-rate auto mode identical on one or two Bluetooth adapters. Most riders need no heart-rate configuration on any Pi.

### Heart-rate auto mode no longer depends on adapter count

- **No BLE heart-rate service or BLE strap scan by default.** In auto mode (`heartRateSource: "auto"`, `heartRateEnabled` unset, no `heartRateDevice`), Gymnasticon no longer exposes the BLE Heart Rate service (`0x180D`) or scans for a BLE strap/watch, on any number of adapters.
- **Console heart rate still reaches ANT+ automatically.** Keiser and FTMS console heart rate opens the lazy ANT+ HRM channel on the first positive reading, with no configuration.
- **Explicit BLE heart-rate relay is unchanged.** `heartRateEnabled: true`, `heartRateDevice`, and `heartRateSource: "sensor"` still enable BLE HR output from startup and scan for an external strap or watch.
- **Why:** auto mode cannot tell whether receivers already get heart rate directly. Keeping BLE HR off by default prevents a 0 bpm BLE HR sensor confusing Garmin Edge devices on two-adapter setups (issue #21), avoids duplicate ANT+ HR sensors when a watch already broadcasts, and stops the bridge from taking a strap's Bluetooth connection.
- **Migration:** two-adapter users who relied on the automatic BLE strap/watch relay should set `"heartRateEnabled": true` or `"heartRateDevice": "<name>"`. Keiser/FTMS riders who want console (chest-strap) heart rate in a Bluetooth-only app, such as Zwift on Apple TV or iPad, should set `"heartRateSource": "bike"`.
- **Clearer startup log and docs.** The auto-mode log now explains what happens and how to opt in. README and troubleshooting guidance were updated, including Garmin watch + Wahoo KICKR HEADWIND setups (no config needed on any Pi) and Apple Watch relay opt-in.

### Also included since v3.5.2

The v3.5.3, v3.5.4, and v3.5.5 changes are included in this release:

- **v3.5.3:** single-adapter heart-rate gating for Garmin Edge compatibility (issue #21), plus Garmin/Keiser/IC8/Flywheel/FTMS/Peloton lifecycle, BLE/HR race, config/CLI, and deployment/image fixes.
- **v3.5.4:** ANT+ HRM manufacturer/product information pages, Bicycle Power common-page timing and counters, Keiser review-mode filtering, deferred BLE rebuild and idle-log fixes, and README updates.
- **v3.5.5:** ANT+ framing errors no longer reset the stick; stuck starts retry with exponential backoff; transient USB probe errors no longer look like an unplugged stick; deferred checks use sysfs instead of frequent radio probes; quieter and more accurate bike-wait logs; lazy-load and timer test fixes.

See [CHANGELOG.md](https://github.com/4o4R/gymnasticonV2/blob/v3.5.6/CHANGELOG.md) for the full list.

### Verification

- 3,338 assertions pass on Node 22 and Node 14.21.3.
- ESLint is clean, and all 21 deployment checks pass.
- Node.js **14.21.3** remains the supported Raspberry Pi runtime.

### Release assets

- Source package: `4o4r-gymnasticon-3.5.6.tgz`
- Raspberry Pi images: `Gymnasticon-modern-v3.5.6.img.xz` (Bookworm) and `Gymnasticon-legacy-v3.5.6.img.xz` (Buster)
- SHA256 checksums for every asset

[Changes since v3.5.2](https://github.com/4o4R/gymnasticonV2/compare/v3.5.2...v3.5.6)
