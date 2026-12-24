# Changelog

## [3.5.7] - 2026-12-24
### Added
- Autodetect now finds any bike that uses the standard Bluetooth fitness machine service (FTMS), with no `"bike": "ftms"` setting. Bikes recognized by name get a 5-second head start; after that the FTMS bike with the strongest signal is used. If nobody pedals a bike chosen this way within 3 minutes, it is released so it cannot block the rider's own bike. Machines that announce themselves as something other than a bike are skipped, and nothing is guessed when a specific bike is set by address or equipment ID.
- Peloton Bike and Bike+ work without a cable through the Grupetto app on the Peloton tablet, which autodetect recognizes. Checked against Grupetto's published data format; not yet confirmed on a real bike.

### Fixed
- A bike whose name had not arrived yet could be mistaken for a Schwinn IC8 when it advertised both speed/cadence and FTMS.

## [3.5.6] - 2026-12-22
### Changed
- Heart-rate auto mode is now identical on one or two Bluetooth adapters: no BLE Heart Rate service and no BLE heart-rate scan unless configured. Console heart rate (Keiser/FTMS chest strap) still reaches ANT+ automatically. Two-adapter users who relied on the automatic BLE strap/watch relay should set `"heartRateEnabled": true` or `"heartRateDevice": "<name>"`. This prevents a 0 bpm BLE HR sensor (issue #21 on two-adapter setups), duplicate ANT+ HR sensors when a watch already broadcasts, and the bridge taking a strap's Bluetooth connection.
- Keiser/FTMS riders who want console (chest-strap) heart rate in a Bluetooth-only app, such as Zwift on Apple TV or iPad, should set `"heartRateSource": "bike"`.

## [3.5.5] - 2026-12-22
### Changed
- Documented that the Pi Zero 2 W dual-adapter `serverAdapters` advice makes the onboard radio scan and advertise simultaneously, and added the full set of causes for the `Heart-rate rebroadcast disabled` log line.

### Fixed
- ANT+ no longer resets the stick on framing errors; outbound broadcasting continues while the driver's broken inbound parser is left alone.
- Stuck ANT+ starts that never finish are closed and retried with exponential backoff from 10 seconds up to 5 minutes.
- A transient USB enumeration/probe error no longer makes ANT+ look unplugged and stops mid-ride output.
- Deferred BLE rebuilds check adapter existence through sysfs instead of probing every 5 seconds.
- Removed the unused `lsusb` probe from adapter detection.
- Bike connect-watchdog failures are logged in full every time instead of being throttled as quiet waiting.

## [3.5.4] - 2026-12-22
### Changed
- Heart-rate output is now split between BLE and ANT+. In auto mode (`heartRateSource: "auto"`, `heartRateEnabled` unset, no `heartRateDevice`) a single-adapter setup no longer advertises the BLE Heart Rate service for Keiser/FTMS console heart rate; the ANT+ HRM channel opens lazily on the first valid heart rate above 0 and stays open until ANT+ stops. Explicit HR configuration (`heartRateEnabled: true`, `heartRateDevice`, `heartRateSource: "sensor"`, or `heartRateSource: "bike"` on a Keiser/FTMS bike) keeps the existing eager BLE/ANT+ behavior, and dual-adapter auto still exposes BLE HR. Strap riders who want BLE heart rate on a single-adapter setup should set `heartRateEnabled: true`.

### Fixed
- Peloton autodetect now identifies USB ANT+ sticks by sysfs USB vendor ID (`0fcf`) instead of mistaking them for Peloton consoles.
- ANT+ resilience and spec fixes: `SYNC missing` framing errors keep broadcasting instead of suspending channels, with a rate-limited warning and a stick reset after three errors within 10 seconds (at most one reset per 30 seconds); mid-ride maintenance probes stick presence every 10 seconds to recover a plugged or unplugged stick; `DynamicAntStick` exposes `reset()` and presence probing; `gd-ant-plus` loads lazily so a native load failure leaves BLE working; FE-C page 25 flags use `0x30`; `antDeviceId: 0` now produces a schema warning.
- ANT+ HRM now sends manufacturer information (page 2) and product information (page 3), rotating background pages 1 → 2 → 3; Bicycle Power common pages are interleaved on a 100-write cycle within the 121-message rule, and its update event count and accumulated power advance only on power-data pages.
- Keiser review-mode packets (data types 1–99 and 255) are ignored during discovery and autodetect so a sleeping console in review mode cannot cause reconnect churn; identity matching still accepts all documented data types and connected clients emit no stats for review packets.
- BLE lifecycle fixes: queued rebuilds defer while a central is connected (applying after disconnect, session end, or immediately if the live adapter disappears); every rebuild allocates a fresh patched bleno instance instead of reusing a retired singleton; autodetect gets a 5-second watchdog margin; dead `BLENO_MAX_CONNECTIONS` assignments were removed; idle bike discovery logs “waiting for the bike” once and throttles repeat summaries to one every 10 minutes with the scan count while keeping first-failure diagnostic hints.
- README corrections: Pi Zero 2 W multi-output requires explicit `"serverAdapters": ["hci1", "hci0"]`, and late-enumerating dongles are documented as not recalculating `multiAdapter` until restart.

## [3.5.3] - 2026-12-22
### Fixed
- Single-adapter auto setups no longer advertise the BLE Heart Rate service (`0x180d`) or ANT+ HRM channel without an HR source. Keiser/FTMS console HR, `heartRateEnabled: true`, `heartRateDevice`, `heartRateSource: "sensor"`, and dual-adapter auto scanning still expose HR. This prevents Garmin Edge devices from classifying the bridge as HR-only and dropping the power/cadence connection (issue #21); `heartRateEnabled: false` remains a manual override. README/troubleshooting guidance covers BLE-paired Garmin Edge users on Keiser/FTMS and dual-adapter setups.
- Garmin/Keiser/IC8/Flywheel/FTMS/Peloton and CSC lifecycle fixes: unknown/non-MAC BLE addresses no longer throw; CSC unsubscribes are bounded, separate speed/cadence sensors avoid joining the wrong link, and implausible counter jumps no longer emit fake zero samples; Flywheel/IC8/FTMS/Peloton cancellation, cleanup, idle-rest and serial-failure paths are hardened.
- BLE/HR race fixes: stale `disconnectPeripheral` cleanup cannot detach a newer link, connection-manager error codes/causes and `connectionRetries: 0` behave correctly, scan acquisition rolls back on cancellation, non-HCI bleno bindings are tolerated, and heart-rate stale-timeout/discovery-timeout races back off cleanly.
- App radio and ANT+ fixes: adapter roles and noble rebinds wait for in-flight bike connects and advertising starts, healthy mid-ride outputs stay live across adapter role changes while failed recovery rebuilds on the surviving adapter with throttled retries, ANT+ stop/start and lazy stick reopening are serialized, an opened stick is closed even before its startup event fires, lazy-stick listeners are detached and stale shutdown events cannot affect a newer stick, HRM channel enable/disable is synchronized while broadcasting, and power/cadence/accumulated-power encoding is clamped.
- Config/CLI and wrapper fixes: unset `antEnabled` follows `antAuto`, explicit single `serverAdapter` stays pinned, `defaultBike` rejects recursive `autodetect`, `powerSmoothing: 1` no longer freezes readings, dead connect-timeout code was removed, and `GymnasticonApp` builds helpers from merged config and cleans up health monitoring on failure.
- Deployment/image fixes: SSH key-only login works without re-enabling passwords, non-`pi` first users get the right profile home/ownership, `gymnasticon-mods.service` no longer hardcodes `pi`, template config includes the documented timeout values, and README install commands include `--unsafe-perm`.

## [3.5.2] - 2026-12-22
### Fixed
- Recovery and logging paths now run through a logger that actually has `warn()`. Failed BLE advertising at ride start no longer throws and drops the bike, and sensor warnings/timeouts no longer cause an uncaught `TypeError`.
- FTMS split-record assembly discards an expired More Data fragment instead of merging stale power/cadence into a later record (an old 200 W fragment can no longer flash back after the bike stops).
- IC8 CSC speed and cadence reject implausible counter-reset deltas, so a console counter reset cannot broadcast an enormous speed or RPM spike.
- Peloton keeps a serial error sink while closing a failed port; late write-error events are absorbed instead of terminating the process.
- A combined wheel+crank BLE sensor can be shared even when it stops advertising after the first client connects: the second CSC client joins the live GATT link without waiting for another discovery event.
- Adapter roles derived by CLI hardware detection are marked as derived and recomputed when a USB radio is unplugged; explicit `serverAdapter`/`serverAdapters` settings remain sticky.
- Configuration accepts the legacy quoted `antDeviceId` spelling (e.g. `"34567"`) while still validating the integer range.
- The bootfs SSH opt-in service queues `systemctl stop/restart ssh` with `--no-block` to avoid a systemd ordering deadlock.

## [3.5.1] - 2026-12-22
### Fixed
- Restored `tape` as a devDependency and lockfile entry. The test harness imports it, so removing it as an unused production dependency broke `npm ci` in CI (`Cannot find module 'tape'`). All runtime dependencies are unchanged.

## [3.5.0] - 2026-12-22
### Added
- JSON configuration is validated against a schema before reaching the app. Invalid types/ranges/enums, unknown keys, `null`/array files, UTF-8 BOMs, and trailing commas now produce clear `[gym-config]` warnings and per-key fallbacks instead of crashing/restarting, silently disabling timers, or concatenating strings into wattage. `--config` works again alongside `--config-path`, and `"antAuto": false` in JSON is honored.
- Bootfs SSH opt-in: `gymnasticon-ssh.env` (`SSH_ENABLE=1`, `SSH_AUTHORIZED_KEY` or `SSH_PASSWORD`) enables SSH per boot on the read-only overlay image.
- Spec-derived FTMS, CSC, ANT+, Keiser, Peloton, Flywheel and config/CLI regression tests; ANT+ tests assert actual channel device type, period, RF and device IDs.
- `scripts/patch-dependencies.cjs` fixes the `gd-ant-plus@0.0.29` checksum bug (`(checksum ^ byte) % 0xFF` → `& 0xFF`) on install, idempotently.
- `powerSmoothing` option (default `0.8`) is documented; `powerSmoothing`/`healthCheckInterval`/`connectionTimeout`/`connectionRetries` have defaults.

### Fixed
- External BLE CSC speed/cadence sensors work again: both clients called a noble method that does not exist (`discoverServicesAndCharacteristicsAsync`). The near-duplicate clients now share one implementation using `discoverSomeServicesAndCharacteristicsAsync`, with GATT setup deadlines, disconnect listeners, connect-armed watchdogs, unref'd timers, duplicate-frame suppression, wrap/plausibility clamping, shared wheel+crank link handling, and self-advertisement exclusion.
- FTMS Indoor Bike Data flags bits 8–12 now match the FTMS 1.0 spec (expended energy group, heart rate, MET, elapsed, remaining). Elapsed time can no longer be misread as heart rate. Split records (More Data bit) are merged without blanking power/cadence, while always-set More Data frames flush safely; tests account for every byte including the SP900 trailing vendor byte. FtmsBikeClient forwards resistance, expires omitted fields correctly, releases the GATT link on failed connects, releases silent consoles on idle timeout, and wakes/sleeps correctly on reconnect. IC4/IC5/IC8 connect failures release the peripheral; IC8 matching rejects “8C6E”/“C61A”/“Schwinn 170” false positives.
- ANT+: Bike Speed and Bike Cadence use the spec periods `8118` and `8102`; FE-C page 0x19 accumulated power matches its event count; FE page 0x10 equipment type is `0x19`; HRM page 0 no longer carries operating time (page 1 does); device IDs allocate uniquely through `1`–`65535` skipping wildcard `0`; the ANT stick has an `error` listener, survives unplug/self-reset, and `close()` never throws.
- Keiser: anchored name/payload matching rejects headphone/non-Keiser devices; disconnect cancels discovery; scanStop is repaired in the shared scan coordinator; first-speed baseline no longer reports ~4× speed; configured `bikeDisconnectTimeout` (including `0`) is respected and synthetic zero stats no longer reset the app timer; gear/calories/duration/distance are exposed in diagnostics/stats and a throttled `[keiser]` log; the equipment-ID-0 hint logs once per process.
- Peloton validates frame header/length/checksum and ignores malformed frames; late cancelled opens cannot disconnect a newer connection. Flywheel selects notify/write UART characteristics by UUID rather than handle order. Bot `disconnect()` is async so app teardown `.catch()` works.
- App/radio: maintenance runs between rides; timed-out `disconnectPeripheral` can retry; stale-link handles are scoped per adapter; explicit `serverAdapters` stays sticky; HR client/self-exclusion rebuild survives noble fallback; failed advertising at ride start is retried without dropping the bike; keep-alive pings reset during real rides; `bikeConnectTimeout: 0` uses a safe finite default; speed estimator returns 0 at 0 cadence and validates bounds; adapter names are strictly validated and passed via `execFileSync` (no shell); hotplug probing is throttled to 60 s mid-ride; pause/grace timing (up to 120 s by default) is documented accurately.
- Installer re-runs reuse an existing checkout and keep the service unit if an update fails; uses `--production` (npm 6 on Node 14 ignores `--omit=dev`); installs `usbutils`; removes passwordless console autologin and avoids restarting getty; image stage fixes serial-console sed, rootfs firmware source, Wi-Fi PSK/SSID encoding for special characters, and wrapper error handling. Images ship with no default password, no autologin and SSH disabled by default.
- BLE HR clamps to 0–255 instead of wrapping (`300` no longer becomes `44`); CSC Feature starts as `0x0003` (wheel+crank). Cycling Power clamps power and crank encoding is tested. Stats logging is throttled at info level, per-sample at debug.
- Removed dead code and false-confidence files (`src/bikes/base.js`, `src/util/platform.js`, `src/util/metrics.js`, `verify-fixes.js`, `src/test/multi-sensor-integration.mjs`, Keiser `startScanWithFallback`, extended-scan plumbing, dead advertising payload builder), moved `tape` from production to dev dependencies, and made `npm run lint` cover `.mjs`.
- Corrected inaccurate CHANGELOG/README claims (bootfs is read-only after first boot, ANT+ stick is output-only, `heartRateDevice` opt-in, sensor retry behavior, image SSH credentials, and previous release notes).

## [3.4.0] - 2026-12-22
### Added
- Optional external BLE CSC wheel/cadence sensor options were introduced but were non-functional until the client fixes in 3.5.0.
- MAC address pinning for the Schwinn IC4 / Schwinn 290 (`ic4Address`), LifeFitness IC5 (`ic5Address`), and Schwinn IC8 / Bowflex C6 (`ic8Address`) profiles.
- IC8 / Bowflex C6 can derive speed from CSC wheel data when FTMS speed is absent.
- `heartRateDevice` configuration default (the CLI flag already existed) and per-device failure backoff so an unusable strap/watch no longer forces continuous rediscovery.
- Unit tests for the Peloton serial client, IC5 matching/pinning, and cycling-power clamping.

### Fixed
- The `ftms` connect budget now includes the console-sleep wait when waiting for a console to sleep; the idle-rest scan goes through the shared scan coordinator and is always stopped. (FTMS flag decoding and More Data handling were corrected in 3.5.0.)
- Peloton serial handling: truncated frames and invalid digits are ignored, power and cadence expire independently, serial errors close the port and emit a single disconnect instead of crashing, and a connect attempt can be cancelled while the port is opening. (Header/checksum validation was added in 3.5.0.)
- IC4 no longer requires the FTMS service UUID in the advertisement, falls back to `subscribeAsync()` when the manual CCCD write is unavailable, and handles cancelled connects.
- IC5 autodetection is limited to IC5/bike-specific names instead of matching broad "Life Fitness" equipment; IC8 nameless detection requires both CSC and FTMS UUIDs; IC8 optional service failures no longer abort the connection; IC8 resistance accepts one- or two-byte payloads; IC8 no longer adds its own power smoother (the app still applies the configured `powerSmoothing` EWMA); disconnect resets runtime state.
- Flywheel connection-parameter updates use an `hcitool` path fallback, a bounded timeout, and log a visible warning when the workaround cannot run instead of failing silently.
- Heart-rate client honours a configured device name as a strict filter, backs off failed devices, and drops a silent connected sensor after a stale timeout so scanning can recover.
- Cycling Power Measurement clamps power to the signed 16-bit range instead of throwing on out-of-range values.
- Per-sample bike stats logging is throttled to once every 5 seconds at info level; every sample remains available at debug level.

## [3.3.0] - 2026-12-21
### Added
- Keiser M Series broadcasts now parse and forward the console heart rate (5 kHz strap), native distance (km or miles), gear, calories, and duration. Keiser speed now uses the console's native distance (held between 0.1 km / 0.1 mile increments) instead of only the cadence estimate.
- Additive ANT+ profiles are broadcast alongside the existing Bicycle Power and combined Speed/Cadence channels and are enabled by default: Heart Rate Monitor (device type `0x78`, device id + 2), dedicated Bike Speed (`0x7B`, +3) and Bike Cadence (`0x7A`, +4), and FE-C indoor trainer (device type `0x11`, +5) with general FE and trainer data pages. Disable any of them with `antHrmEnabled`, `antFeCEnabled`, or `antSplitSpeedCadenceEnabled` in `gymnasticon.json`. FE-C is telemetry-only and never changes resistance.
- ANT+ manufacturer/product common pages are sent with placeholder identity values (`manufacturerId 0xFFFF`, model `1`, serial `1`), configurable in 3.5.0+ via `AntServer` options.
- Heart-rate output is now independent from external BLE sensor scanning: the BLE Heart Rate Service and ANT+ HRM are available by default whenever heart rate comes from the bike console or a strap/watch. `heartRateSource` (`auto`, `bike`, or `sensor`) chooses precedence; `auto` prefers a fresh BLE strap/watch reading and falls back to console heart rate.
- README documents `speedFallback` JSON and CLI options plus the new ANT+ profiles.

### Fixed
- Explicit `--speed-*` CLI flags now override a `speedFallback` object in `gymnasticon.json` instead of being silently replaced by it.
- Keiser match diagnostics no longer log on every advertisement; a console reporting the factory-default equipment ID `0` logs a hint (made once-per-process in 3.5.0).

## [3.2.1] - 2026-12-21
### Changed
- Gymnasticon V2 is now licensed under the MIT + NO CLAUDE License (MITNC-1.0); see `LICENSE`. `package.json` declares `SEE LICENSE IN LICENSE`. Portions derived from the original ptx2/gymnasticon project remain MIT-licensed (`THIRD-PARTY-NOTICES.md`), which now ships in the npm package and the Raspberry Pi images.

## [3.2.0] - 2026-12-21
### Added
- `ftms` bike profile for consoles that speak the standard Bluetooth Fitness Machine Service (Indoor Bike Data). It parses the standard fields and works with consoles that do not advertise the FTMS service; autodetect recognises iConsole+ consoles (for example the Abilica SP900) by name. For other FTMS bikes set `"bike": "ftms"`; `ftmsAddress` pins a MAC, `ftmsIdleTimeout` (default 600 s) releases an idle bike so its console can sleep, and `ftmsConsoleSleep` (default 240 s) is how long that console stays awake after release.
- Single-radio link tuning: central links request a 30-50 ms connection interval instead of noble's 7.5-15 ms, the advertised peripheral link asks the receiver for the same interval and a 4 s supervision timeout, and link parameters, parameter-update answers and disconnect reasons are logged as `[ble-link]` lines.

### Fixed
- The manual installer (`deploy/install.sh`) downloads Node.js from the official nodejs.org archives (unofficial-builds for armv6l, which does not have official builds) and verifies it against SHASUMS256.txt, because NodeSource's Node 14 setup script installs a stale signing key on current Raspberry Pi OS images.
- Advertise the sensor with a Complete Local Name (and in the advertisement itself when it fits), so Garmin devices list it when pairing.
- Pad the HCI socket filter from 14 to 16 bytes. Linux 6.9+ rejects the shorter filter, leaving noble stuck in state `unknown` with no devices found.
- On a shared radio, bleno no longer adopts the bike's connection as its main link, so a watch disconnect still resumes advertising.
- In multi-role mode, peer ATT requests on links noble opens are answered (an MTU exchange gets the MTU response, other requests get Request Not Supported) instead of being ignored and timing out.
- Close central links on the bike adapter that noble has lost track of before each bike connect attempt, so a bike left connected and silent by a missed disconnect can be found again.
- The health monitor and advertising-stall check use the monotonic clock, so an NTP clock step after boot no longer makes fresh metrics look stale or a pending advertising restart look stalled.

## [3.1.1] - 2026-12-19
### Fixed
- Bluetooth adapter detection no longer mistakes the kernel's per-connection `hciN:handle` entries in `/sys/class/bluetooth` (for example `hci0:64`) for Bluetooth adapters. With a bike connected on a single-radio Pi, the extra entry looked like an adapter change, so Gymnasticon tried to start BLE advertising on it (failing with `Command Disallowed`) and tore down and retried instead of staying connected.

## [3.1.0] - 2026-12-16
### Fixed
- Malformed ANT+ device ID types fall back to the default at startup. Valid numeric strings continue to preserve existing power pairings.
- The Raspberry Pi image builder packages the checked-out working tree into its source archive; commit all changes before building release images.
- A partial `gymnasticon.json` is no longer ignored. A file missing the required `bike` or `serverName` used to be discarded entirely (except a few adapter/ANT+ keys read earlier), so settings such as `powerScale` silently did not apply. Missing required fields are now filled from the defaults and marked `(not in file; default)` in the startup log.
- Speed and cadence shown by ANT+ and Bluetooth receivers no longer jump above and below the bike's displayed values (for example a steady 90 rpm read as alternating 60/120 rpm). The "last wheel/crank event" times are now the moments the last whole revolutions were completed instead of the time the bike's stats message arrived, so whole-revolution rounding and Bluetooth delivery jitter no longer distort the computed values. Revolution counts (and therefore distance) are unchanged.
- Revolution timing uses a monotonic clock instead of the wall clock, so the system clock being set after boot (common on a Pi with no real-time clock) can no longer add phantom distance or produce a speed spike. Event times also come from an internal timeline that only moves forward, so even a backwards timestamp from any source cannot freeze them.

### Added
- ANT+ output now also broadcasts the Bicycle Speed and Cadence profile (device type 0x79) on a second channel, so ANT+ head units and apps receive speed alongside power. The sensor uses `antDeviceId` + 1 and reuses the wheel/crank counters already sent over BLE CSC. An `antDeviceId` written as a numeric string (e.g. `"34567"`) is still honored, so existing power meter pairings are kept.
- Startup now prints every setting read from `gymnasticon.json` (one `key = value` per line, comment keys skipped) without needing `DEBUG`. A setting replaced by a command-line flag or a startup adjustment such as a missing-adapter fallback shows the value actually used. A missing config file that is created from defaults is reported as such.

## [3.0.1] - 2026-10-25
### Fixed
- A controller that never completes an advertising command no longer disables that output until process restart. A retry retires its old native stack and creates a fresh binding while preserving healthy mirrors and rejecting late callbacks.
- Pi image capability cleanup runs on the build host, outside pi-gen's chroot that drops CAP_SETFCAP. Missing tools, failed reads and failed removal stop the build with explicit errors.
- Cancelled optional-sensor scan acquisition no longer leaves clients waiting on an unowned scan. Intentional stop cancels pending discovery and retries, and releases pending or late sensor connections without disturbing a successor. HR scan errors release their listeners while continuous discovery still accepts late sensors.
- Deployment fixtures reject a missing installer boundary before executing any shell commands.
- A telemetry gap now only zeroes the outputs: the bike is reconnected after `bikeDisconnectTimeout` (60 s) and an app or watch keeps its connection for `serverReconnectGrace` (60 s) instead of being dropped after 10 seconds. The health monitor no longer imposes a second, shorter deadline.
- A pause, watch reconnect or console sleep no longer needs a restart: cancelled bike discovery cannot reconnect itself later (IC4/IC8/Flywheel), autodetect hands its match to the bike client instead of scanning twice, and Keiser holds the shared scan claim so an accessory timeout cannot stop beacon reception.
- Heart-rate discovery failures retry with backoff instead of disabling heart rate until a restart, and optional accessories start after advertising so they cannot delay keep-alives or bike recovery.
- Advertising recovers during an ongoing ride: a stalled or reset output is retired and rebuilt by a background health check without disturbing healthy mirrors.
- Power smoothing restarts at a stop and at teardown, so a returning rider sees real watts instead of the previous ride's average. IC8/C6 native FTMS values expire after 10 seconds of silence.
- The Wi-Fi bootstrap helper reads credentials as literal text (spaces, `$`, `#`, quotes), the installer keeps an existing checkout and `/etc/gymnasticon.json` on re-runs, and overlayroot ships in modern images so first boot works offline.
- Startup no longer waits for `network-online.target`, so a Pi with no Wi-Fi configured reaches "advertising" in seconds instead of minutes. The adapter reprobe is bounded and finishes before the app opens the radio.
- Bluetooth radio roles follow the hardware: a USB adapter that enumerates after boot is promoted to the advertising radio, a vanished bike radio is replaced when nothing is riding, and advertising is rebuilt when a live output fails.
- A stray unhandled promise rejection is logged instead of terminating the service, so an unexpected async failure no longer drops the watch and all sensors.
- Concurrent advertising starts are serialized so a maintenance retry cannot open a second set of bindings for the same adapter.
- Keiser's stats-timeout scan restart now goes through the shared scan owner instead of starting a second scan behind the coordinator's back.

### Documentation
- Document the expected single reboot on first boot, the `no_read_only` opt-out and that `bootfs` settings are re-applied on every boot, including how `gymnasticon.json` is copied over `/etc/gymnasticon.json`.

### Added
- `bikeDisconnectTimeout` / `--bike-disconnect-timeout` and `serverReconnectGrace` / `--server-reconnect-grace` control how long a pause reports zero and how long a receiver stays connected during bike recovery.

### Documentation
- The README and troubleshooting guide now state that each advertising adapter serves one training app or watch connection, and that advertising resumes automatically when a client disconnects while a bike is connected.

### Verification
- Regressions exercise the pinned Bleno/App recovery path, pi-gen's dropped capability context, cancelled sensor ownership and late discovery. Physical Pi boot and radio pairing still require target-hardware validation.

## [3.0.0] - 2026-10-24
### Fixed
- Pi image services retain both ambient Bluetooth capabilities through Node and child commands. File capabilities on the runtime previously stripped NET_ADMIN under the unprivileged systemd account, leaving adapter-recovery subprocesses without permissions.
- CLI version reporting reads Gymnasticon's packaged metadata instead of guessing from the working directory. Pi image installs export the intended user and group into chrooted commands.
- Scan startup and shared ownership now cancel the pinned noble callbacks belonging to an expired request, so a late scan event cannot stop its successor. Optional scan startup also has its own deadline.
- Pending and queued LE connections use bounded cancellation, including the controller's LE Create Connection Cancel command; late successful links are disconnected using their real handle. An unconfirmed bike cancellation reopens the radio before retrying.
- Heart-rate setup listens for link loss before GATT discovery, bounds setup, and retains each attempt's peripheral through shutdown so late links cannot leak.
- Bike discovery and connection have separate watchdog budgets, allowing autodetection to return and connect its configured fallback. Shutdown cancels initial radio readiness, discovery, advertising startup, and pending retry waits.
- Advertising commands and service registration share one startup deadline. Cancelled adapters stop late controller completions, and multi-output shutdown includes failed adapters.
- IC4/IC8 assemble split FTMS records before publishing, IC8 waits for elapsed crank inactivity before reporting a stop, and FTMS resistance contributes to estimated power.
- SC Control Point responses use opcode `0x10`, require indication subscription, and serialize procedures until confirmation. Unsupported bike calibration is reported honestly.
- Bookworm image builds retain their current mirrors; Buster normalization also repairs old `archive.raspbian.org` sources. Overlay setup fails before disabling its recovery helper or rebooting when a command fails.
- Native source builds pin a Python 3 compatible project-local `node-gyp` because native build helpers can bypass npm's global toolchain override.
- Importing BLE characteristic constructors no longer initializes bleno's default HCI binding, which previously kept Linux running after shutdown when no bike had connected.
- IC4/Flywheel connections no longer pass an options object to noble's callback-based `connectAsync()`, which threw `TypeError: callback is not a function` when the link completed and could restart the service in a loop. The 10 s connect budget is now enforced by the caller.
- CSC/telemetry counters are no longer corrupted during normal riding: the simulated pedal path passed milliseconds into an integrator that expects seconds (120 rpm produced 55,027 crank revolutions in 30 ms). Integration is now explicitly seconds-based with a defensive clamp.
- BLE scan discovery deadlines are armed before controller startup (including `Command Disallowed` failures), and the application gives discovery and fallback connection separate bounded waits.
- Optional sensors share one refcounted scan owner instead of starting and stopping each other's scans, so heart-rate, speed and cadence discovery can no longer leave a later bridge app undiscovered.
- The simulated pedal emitter stops on disconnect and shutdown, and is only armed in bot mode — real bike telemetry mirrors cadence without scheduling synthetic pedal strokes.
- Noble and bleno's recurring `pollIsDevUp` timers are neutralized during shutdown so the process can exit.
- Each noble instance binds its own HCI adapter at bind time (`hci0`/`hci1` produced `[0, 0]` before), keeping a dedicated heart-rate radio from stealing the bike's adapter.
- Heart-rate teardown is now intentional-stop aware: it no longer restarts scanning after `disconnect()`, releases a physically connected peripheral after failed GATT setup, and cannot mark an obsolete connection as connected.
- Keiser selection isolates the configured MAC address; other consoles with the same shared name or Keiser payload are no longer accepted during or after discovery. When the adapter cannot resolve an address, identity falls back to the equipment ID that Keiser documents as the primary identifier (byte 5), so a ride is no longer dropped mid-session. Realtime `data-type` values are now validated as 0 or 128–227 (228–254 was wrongly accepted, 128 rejected).
- IC8/C6 CSC parsing honours the wheel fields that precede crank data (a valid 60 rpm packet decoded as zero) and reports zero power/cadence after elapsed crank inactivity instead of treating ordinary repeated events as stops.
- IC8/C6 now uses native FTMS power/cadence when the console publishes the Indoor Bike Data characteristic, falling back to CSC or to cadence + resistance estimation when it does not. The flag-driven FTMS decoder is shared with IC4.
- Advertising startup is bounded for every bleno transport: an adapter that never reports `poweredOn` no longer stalls multi-output startup, the base `BleServer` uses the same bound, and remaining adapters keep advertising in an explicitly logged degraded mode.
- The CSC service now includes the mandatory SC Control Point characteristic (2A55) alongside wheel/crank support.
- Native dependency load failures surface as actionable errors in production instead of silently substituting development stubs (a failed ABI load previously produced a fake `poweredOn` adapter). Stubs remain available on Windows and in tests.
- The packaged npm tarball includes `scripts/`, which `preinstall`/`postinstall` require.
- Manual installation installs a Node 14 compatible `node-gyp` before deriving `npm_config_node_gyp` instead of referencing a path that does not exist on npm 6.
- Legacy Buster mirrors use `legacy.raspbian.org` (the retired `archive.raspbian.org` endpoint returns HTTP 404), including the pi-gen config, installer and image stages.
- Image boot helpers no longer rely on `ExecCondition=`, which systemd 241 (Buster) does not support, so the `no_read_only` opt-out and the config-copy gate work again.
- Boot Bluetooth recovery runs before Gymnasticon and never restarts `hciuart` while it is active, so a working radio is not reset during scanning or riding.

### Added
- `keiserEquipmentId` config key and `--keiser-equipment-id` CLI flag select a Keiser console by the equipment ID Keiser documents as its primary identifier (0–200). Unlike a MAC filter it still works when the adapter reports no usable address, and `parse()` now exposes the equipment ID it reads for diagnostics.

### Documentation
- The supported-bike table no longer claims IC5/Schwinn 290 power estimation that is not implemented, and a "Known limitations" block records the remaining capture gap and how Keiser isolation degrades when every console keeps the default equipment ID of 0.

### Tests
- Node 14 regressions cover packet assembly, real pinned-library cancellation, late callbacks and shutdown. Linux deployment checks execute the actual mirror and overlay commands in isolated fixtures; CI runs them alongside the JavaScript suite.

## [2.0.9] - 2026-08-30
### Fixed
- BLE scans no longer hang when noble's state stays `unknown` (seen on some Pi/BlueZ combos): `stopScanningAsync()` could wait forever for a `scanStop` event, which froze autodetect — no "No supported bike found" log, no fallback bike, and no advertising — and also stalled SIGTERM shutdown. Scan results now resolve immediately, and scan-stopping is bounded everywhere (ble-scan, Keiser disconnect, heart-rate client).

### Tests
- Added regressions for `scan()` resolving on timeout/match even when `stopScanningAsync` never settles; the suite now contains 218 passing assertions.

## [2.0.8] - 2026-08-29
### Fixed
- Autodetect no longer fails silently when no bike is found. After each scan it reports how many BLE devices the radio actually saw (with sample names) and prints actionable guidance: power the bike on, pedal once so it broadcasts, and confirm no phone/watch/tablet is currently connected to it (most bikes stop advertising while connected). This turns a "nothing seems to be happening" scan into a readable diagnostic and is the first thing to check when the Watch/Quest never see `GymnasticonV2`.
- Schwinn IC8 / Bowflex C6 detection now also matches the CSC (0x1816) and FTMS (0x1826) service UUIDs when the advertisement omits the local name, so these bikes are discovered even when they broadcast without a readable name.

### Tests
- Added regressions for autodetect no-match feedback, per-scan BLE visibility counting, and IC8/C6 service-UUID matching; the suite now contains 216 passing assertions.

### Build tooling
- Buster image builds are unblocked on WSL2 by neutralizing `sync()` during the build: the host kernel's `sync()` syscall wedges in `D` state (flushing every filesystem), which also wedges qemu-emulated syncs. `build.sh` now (1) patches the container's debootstrap, (2) replaces `/bin/sync` + `/usr/bin/sync` in the rootfs with no-ops, and (3) neutralizes the `sync` in pi-gen's `unmount_image()`. The v2.0.8 release ships both the modern (Bookworm) and legacy (Buster) images.

## [2.0.7] - 2026-08-28
### Fixed
- Release noble and bleno native HCI poll handles during graceful shutdown so SIGINT/SIGTERM can exit cleanly on Raspberry Pi hardware.
- Release abandoned noble bindings during adapter reinitialization instead of leaking one native handle per fallback attempt.
- Continue shutting down the remaining bike, BLE, ANT+, sensor, and monitor resources when one cleanup step fails.
- Add `--ant-enabled` / `--no-ant-enabled` CLI parity with the `antEnabled` JSON setting while retaining `--ant-plus` compatibility.
- Use one canonical systemd service for image and manual installs, with a wrapper that understands both install layouts.

### Tests
- Added regressions for HCI teardown, multi-radio cleanup, ANT+ option precedence, and the canonical service; the suite now contains 200 passing assertions.

## [2.0.6] - 2026-08-28
### Fixed
- Give each Noble/Bleno adapter its own HCI binding instead of sharing cached radio state.
- Cancel timed-out BLE connections cleanly and stop advertising after failed GATT setup.
- Bound bike autodetection so it reaches the configured fallback instead of scanning forever.
- Reject truncated 16-bit heart-rate events and contain timer listener exceptions.
- Register SIGINT/SIGTERM cleanup before the long-running application loop.
- Restore system utilities to the Raspberry Pi service `PATH` and make native-build failures fail CI.
- Pin and verify the ARMv6 Node.js runtime downloaded while building Raspberry Pi images.

### Changed
- Removed the non-connectable `hcitool` scan fallback, obsolete installers, and stale image-build debris.
- Added lint gates and lifecycle regressions; the suite now contains 184 passing assertions.

## [2.0.5] - 2026-08-28
### Fixed
- **Process-crash fixes** — several code paths could kill the whole service via the global `uncaughtException → process.exit(1)` handler:
  - Bot mode: a non-JSON (or `null`) UDP control packet no longer crashes the process; the handler bails out gracefully and the leftover debug logging was removed.
  - Peloton: serial write/drain failures are surfaced as a disconnect instead of throwing from inside the write callback.
  - IC4 and Flywheel: truncated protocol frames are rejected with a graceful parse error instead of a `RangeError` crash.
- **ANT+ broadcasting**
  - The ANT+ server now waits for the stick's async `startup` handshake (instead of configuring the channel before the network key is set), so ANT+ broadcasting actually works on real hardware.
  - The broadcaster fires its first tick immediately and removed dead/ignored timer options.
- **BLE server robustness**
  - A failed `startAdvertising`/`setServices` now resets server state so retries can succeed instead of wedging the server in `starting` forever (which also left a potential zombie advertiser).
  - Removed the nonstandard `0x2903` CCCD descriptors from the notify characteristics (bleno auto-adds the spec-correct `0x2902`).
  - Cycling Power notifications are now trimmed to the populated payload length so the byte count matches the flag bits.
  - The CSC Feature characteristic now updates its value buffer in place, so clients always read the current capability bits.
- **Reconnect robustness**
  - Speed/cadence sensor clients: the stats watchdog now tears down the physical BLE link before reconnecting, preventing an endless "already connected" retry loop.
  - Connection manager: timeout handling no longer races the in-flight `connectAsync`, and the internal connection map no longer leaks entries.
  - IC8: added peripheral-disconnect handling so the app stops advertising stale power/cadence when the bike drops; `disconnect()` now resets crank state.
  - Health monitor: `stale` events are emitted only on the transition into staleness (with recovery on fresh data) instead of every interval, and a zero/negative interval no longer spins a tight loop.
- **Sensor / protocol correctness**
  - Removed the non-functional extended-scan threshold plumbing in 3.5.0; the pinned noble ignores `NOBLE_EXTENDED_SCAN`.
  - Keiser: no longer accepts arbitrary nameless BLE devices that merely share the ubiquitous `02 01` advertisement prefix.
  - Peloton: truncated telemetry frames no longer emit `NaN` power/cadence.
  - Power/speed estimators now guard against `NaN` inputs instead of propagating them.
- **Timers**
  - A throwing timer listener no longer kills a repeating timer (the next tick is always scheduled).
  - `Timer` now supports an `immediate` first tick (used by the ANT+ broadcaster).
- **Tests**
  - Added regression tests for the crash paths (short IC4/Flywheel frames, malformed bot UDP messages, truncated Peloton frames, timer throw-safety/immediate) and corrected the ANT+ startup test to model real stick behavior.

## [2.0.4] - 2026-08-27
### Fixed
- Put first-boot customization files on the macOS-visible `bootfs` partition for Bookworm images.
- Configure Wi-Fi through NetworkManager on Bookworm while retaining the Buster `wpa_supplicant` fallback.
- Handle both `/boot/firmware` and `/boot` in image setup and read-only boot services.

## [2.0.3] - 2026-08-26
### Changed
- Expanded the IC4 Bluetooth matcher to also recognize Schwinn 290 advertising names (shared FTMS payload).
- Hardened noble MTU handling to avoid crashes on rapid disconnect/reconnect.
- Added BLE multi-output mirroring across adapters with new `--ble-multi-output` / `--server-adapters` controls.
- Made hcitool fallback respect the configured adapter and emit clearer setup errors.
- Fixed automatic BLE role assignment on Pi Zero-class dual-radio installs so the onboard adapter scans for the bike while USB BLE dongles advertise to apps; single-adapter installs still fall back to reduced-feature mode.
- Fixed Pi Zero install/image setup by using the actual Node.js path in the systemd service, enabling SSH in generated images, and routing the deprecated Pi Zero setup script through the maintained installer.
- Published modern Bookworm and legacy Buster Raspberry Pi images as release assets.

## 1.4.0

- Added support for Keiser M series bikes. [6c0e4571](https://github.com/ptx2/gymnasticon/commit/6c0e45713ba98b9921f1b70550246d5eded3280e)

## 1.3.0

- Added Peloton active cable support (to use without tablet). [40cd8ce1](https://github.com/ptx2/gymnasticon/commit/40cd8ce1c25da335a286b4f24dfcb0b9c252952d)
- Added support for Schwinn IC4/IC8/Bowflex C6 bike. [7f9b0958](https://github.com/ptx2/gymnasticon/commit/7f9b095887010eed5a81dc1d954b4926148b0c58)
- Added BLE Cycling Speed and Cadence output (use non-Peloton bike with Peloton app). [991e03a7](https://github.com/ptx2/gymnasticon/commit/991e03a7c37ebe10e97f1aa50e9f6af62598ec3e)
- Raspberry Pi headless config via /boot/gymnasticon.json. [67496df1](https://github.com/ptx2/gymnasticon/commit/67496df1fb49da8d1e684da947c7e04d850e1b79)

## 1.2.0
- Added ANT+ Bike Power Profile output (for Garmin Fenix and other watches/bike computers). [d72804f6](https://github.com/ptx2/gymnasticon/commit/d72804f601bc7289219901468860a161183d5e2b)
- Fix Bluetooth LE power/cadence reporting issue for Windows clients. [737f8bf5](https://github.com/ptx2/gymnasticon/commit/737f8bf5744cdee7c138c205915b7b3d26115c80)
- Fix Peloton edge-case where user's last-reported cadence persisted after they'd left the ride screen. [1dc4d0d7](https://github.com/ptx2/gymnasticon/commit/1dc4d0d78ffb29f7904741d076529c7d7617f83f)
- Update bleno dependency to add support for recent macOS. [637d6f90](https://github.com/ptx2/gymnasticon/commit/637d6f90e10e5af23a677893a47836f7ced91ead)
- Update ini transitive dependency to fix CVE-2020-7788. [47bec1cd](https://github.com/ptx2/gymnasticon/commit/47bec1cd385925f236b407bd2e2eb2c946765a2a)

## 1.1.0
- Added support for Peloton data source via USB serial device patched to the Peloton data cable. [d9d5f591](https://github.com/ptx2/gymnasticon/commit/d9d5f591ac2367a663da7bd16f5906a1c4847b24)
- Peloton responsiveness improvements. [aef38383](https://github.com/ptx2/gymnasticon/commit/aef38383f074649ce9b2bde2cea24e2dd58f5eba)
- Fix for devices that require crank data to be sent at least every second. [1f0ac252](https://github.com/ptx2/gymnasticon/commit/1f0ac25223146f4f441ddae12f5d95f291e1d9b5)
- Fix burst of pedal events when going from zero to non-zero cadence. [e1e9c681](https://github.com/ptx2/gymnasticon/commit/e1e9c6817fe912878da042e0132079ae0ae9bde3)
- Fix systemd service to always restarts. [54659c64](https://github.com/ptx2/gymnasticon/commit/54659c6432307ad71d2994cc53e3f902010011b7)

## 1.0.5
- Add fix for accurate cadence reporting. [f807cb48](https://github.com/ptx2/gymnasticon/commit/f807cb48c85711e1bbc695762d9293dfaf8a5982)
- Add error message when run with insufficient capabilities. [7cd90d2f](https://github.com/ptx2/gymnasticon/commit/7cd90d2fcabcb354fb5ade7903fa8eb23a523bdb)

## 1.0.4
- Add power-scale and power-offset CLI options. [d6c0e4e0](https://github.com/ptx2/gymnasticon/commit/d6c0e4e067317e4903fafbe1a9016e02087e402f)

## 1.0.3
- Add fix for Flywheel bike's occasional spurious zero power readings. [8f19542f](https://github.com/ptx2/gymnasticon/commit/8f19542fefdc0a25bfdde8fe13392c6c547253cf)

## 1.0.2
- Use a better default value for pedaling timeout. [6b74a655](https://github.com/ptx2/gymnasticon/commit/6b74a6552daadfd7dde582bfe694926fcfb2f810)
- Add minimum Node.js version to NPM package. [11a0b04f](https://github.com/ptx2/gymnasticon/commit/11a0b04f22d71244db9223fc1820ef727587f03d)

## 1.0.1
- Add transpiled files to NPM package. [16010f89](https://github.com/ptx2/gymnasticon/commit/16010f8931335c66fe61b26d0519594a00b4fbb8)

## 1.0.0
- Initial release. [15374e1d](https://github.com/ptx2/gymnasticon/commit/15374e1d825076da835c052f17426b2b47ca50ef)
