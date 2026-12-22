Gymnasticon v3.5.2 is the corrected v3.5 release. It includes the full v3.5.0 audit fixes plus the follow-up fixes found in the v3.5.1 review.

- **Recovery/logging paths fixed.** `Logger.warn()` now exists, so failed BLE advertising at ride start no longer throws and drops the bike, and sensor stale/disconnect warnings no longer cause uncaught `TypeError`s.
- **FTMS stale fragments fixed.** An expired split record is discarded instead of merging old power/cadence into a later frame; a stopped bike can no longer flash back to a previous 200 W reading.
- **IC8 counter resets fixed.** CSC wheel/crank counter resets are rejected as implausible instead of broadcasting huge speed or cadence spikes.
- **Peloton serial failure fixed.** A late serial `error` event after a failed write is absorbed instead of terminating the process.
- **Combined CSC sensors fixed.** The second speed/cadence client joins the live GATT link even when the combined sensor stops advertising after the first client connects.
- **Adapter hotplug fixed.** CLI-derived adapter lists are marked as derived and recomputed when a USB radio is unplugged; explicit `serverAdapter`/`serverAdapters` settings stay sticky.
- **Legacy ANT+ device IDs fixed.** Quoted strings such as `"antDeviceId": "34567"` still work while non-numeric/out-of-range values are still rejected.
- **SSH boot ordering fixed.** The bootfs SSH opt-in service queues `systemctl stop/restart ssh` with `--no-block`, avoiding the systemd ordering deadlock while still applying the bootfs password/key before SSH starts.
- **Full v3.5.0 feature set included.** External CSC sensors work against noble's real API; FTMS flags/data mapping is spec-correct; ANT+ periods/FE-C/HRM pages and IDs are corrected with the `gd-ant-plus` checksum patch; config JSON is schema-validated; Keiser/Peloton/Flywheel/Bot fixes; installer/image security and Wi-Fi/firmware fixes; dead code removed; power smoothing documented.
- **Verification.** 2,605 assertions pass on Node 22 and Node 14.21.3, ESLint is clean, and 19 deployment + 8 capability checks pass. Node.js **14.21.3** remains the supported Pi runtime.
- **Raspberry Pi images included.** Download `Gymnasticon-modern-v3.5.2.img.xz` for Pi Zero 2 W / Pi 3 / Pi 4 / Pi 400 / CM (Bookworm) or `Gymnasticon-legacy-v3.5.2.img.xz` for Pi Zero / Zero W (Buster, with a USB BLE dongle). SHA256 checksum files are provided for both images and the source package (`4o4r-gymnasticon-3.5.2.tgz`).

[Changes since v3.4.0](https://github.com/4o4R/gymnasticonV2/compare/v3.4.0...v3.5.2)
