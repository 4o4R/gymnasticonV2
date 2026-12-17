Gymnasticon v3.1.0 adds ANT+ speed and cadence for compatible watches, head units, and training apps.

- **ANT+ speed and cadence.** Gymnasticon broadcasts a second ANT+ sensor alongside Bicycle Power. It uses the next device ID, wrapping to 1 after 65535. Existing power pairings keep their configured ID, including IDs saved as numeric strings.
- **Steadier speed and cadence.** BLE and ANT+ event times follow the last whole wheel and crank revolutions. A monotonic clock keeps system time corrections from distorting ride telemetry.
- **Partial configuration.** `gymnasticon.json` can contain just the settings you want to override, such as `powerScale`. Startup logs show the values read from the file, defaults filled in, and command-line overrides.
- **Startup and builds.** Malformed ANT+ device IDs fall back to the default. The Pi image build packages its source from a clean checkout.

Thanks to PickleEngineer for the ANT+ and configuration changes. [Pull request #12](https://github.com/4o4R/gymnasticonV2/pull/12)

Includes modern Bookworm and legacy Buster Raspberry Pi images, the npm package, and SHA256 checksums. Node.js **14.21.3** remains required. Packet tests used simulated radio transport. Physical Pi boot, pairing, and reconnect testing remain pending.

[Changes since v3.0.1](https://github.com/4o4R/gymnasticonV2/compare/v3.0.1...v3.1.0)