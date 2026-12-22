Gymnasticon v3.2.1 is the first release under the MIT + NO CLAUDE License (MITNC-1.0).

- **License.** The project, its npm package and its Raspberry Pi images are now licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE): MIT-style terms for everyone except Anthropic, PBC and its affiliates. `package.json` declares `SEE LICENSE IN LICENSE`. Portions derived from the original [ptx2/gymnasticon](https://github.com/ptx2/gymnasticon) project remain MIT-licensed; `THIRD-PARTY-NOTICES.md` now ships in the npm package and the Pi images.
- **No functional changes.** This is the same code as v3.2.0: the generic `ftms` bike profile, single-radio link tuning and `[ble-link]` logging, Complete Local Name for Garmin pairing, the 16-byte HCI filter for Linux 6.9+, the shared-radio/multi-role fixes, monotonic health checks, and the installer's checksummed Node.js tarballs.

Thanks to chrispz for [pull requests #14-#19](https://github.com/4o4R/gymnasticonV2/pulls?q=is%3Apr+author%3Achrispz) and the generic FTMS profile ([#20](https://github.com/4o4R/gymnasticonV2/issues/20)).

Includes modern Bookworm and legacy Buster Raspberry Pi images, the npm package, and SHA256 checksums. Node.js **14.21.3** remains required.

[Changes since v3.2.0](https://github.com/4o4R/gymnasticonV2/compare/v3.2.0...v3.2.1)