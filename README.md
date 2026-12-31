# NodeCast Enhanced

**Your IPTV experience, enhanced.**

A free, open-source, self-hosted IPTV player for Windows, web browsers and Android TV, focused on flexible playback, Live TV timeshift, programme guides, movies and series.

[![Downloads](https://img.shields.io/badge/Downloads-Preview-blue?logo=github)](https://github.com/dannydowns-source/nodecast-tv-plus/releases) [![License](https://img.shields.io/badge/License-GPL--3.0-blue)](LICENSE) [![Support](https://img.shields.io/badge/Support-PayPal-0070ba?logo=paypal)](https://www.paypal.me/d3cpo647)

[Downloads](#download--install) · [Features](#features) · [Roadmap](#roadmap) · [Documentation](#documentation) · [Support](#support-the-project)

## Download & install

**Development previews — not stable releases.** Browse the [Releases page](https://github.com/dannydowns-source/nodecast-tv-plus/releases) and select the newest Enhanced preview appropriate for your testing needs.

| Platform | Package | Status |
| --- | --- | --- |
| Windows | `NodeCastEnhanced-Setup.exe` | Desktop installer preview |
| Android TV | `NodeCastEnhanced-AndroidTV-debug.apk` | Debug-signed testing APK |
| Checksums | `SHA256SUMS.txt` | Verify downloaded files against the release checksums |

Back up settings before upgrading. Physical-device and installer testing remain necessary. Android TV compatibility and installation requirements may vary. Do not assume that the upstream Docker images contain Enhanced changes.

## Features

- Live TV with channel categories, favourites and programme guides.
- HD and HEVC 4K playback where the source and device support it.
- Live TV timeshift, rewind and fast-forward, with a coloured rewindable timeline.
- Movies and series with metadata, watch history and favourites.
- Subtitle selection, appearance controls and synchronization.
- Xtream Codes, M3U and XMLTV/EPG source support.
- Self-hosted server and Windows system tray controls.

## Development status

| Capability | Status |
| --- | --- |
| Windows HD and HEVC 4K playback | Maintainer-tested in preview |
| Timeshift and coloured timeline | Maintainer-tested in preview |
| Movie and episode subtitles and synchronization | Maintainer-tested in preview |
| Windows startup, tray controls and settings persistence | Maintainer-tested in preview |
| Android TV | Preview; further physical-device testing required |
| Automatic Live TV timeshift | Implemented on Build 296 staging; automated validation passed; device testing pending |
| Redesigned TV Guide | Build 296 staging; Chromium guide tests passed; further features pending |
| BurstSync multiview | Planned |

Maintainer testing is not a guarantee of compatibility with every provider or device.

**Build 296 progress (December 31, 2026):** automatic DVR profile selection, native HEVC capture, rolling storage and confirmed DVR handoff are implemented on staging. [Automated validation passed](https://github.com/dannydowns-source/nodecast-tv-plus/actions/runs/53027303672). Programme search, local in-app reminders and channel favourites improvements are now committed to staging. [Final guide integration](https://github.com/dannydowns-source/nodecast-tv-plus/actions/runs/53028282213) and [Windows/Android release candidate audit](https://github.com/dannydowns-source/nodecast-tv-plus/actions/runs/53028282363) are underway. Physical-device acceptance and exact media binary approval remain pending. Build 296 is not yet released.

## Screenshots

Genuine Enhanced screenshots will be added after capture from running builds. Inherited upstream screenshots are retained in the technical reference and are not presented as Enhanced screenshots.

## Roadmap

- **Build 296:** automatic Live TV timeshift with managed rolling storage, plus TV Guide improvements.
- **Builds 297–299:** further planned improvements and validation.
- **Build 300:** provider-agnostic BurstSync multiview research and implementation, subject to provider capabilities and authorized connection limits. Graceful fallback where simultaneous playback cannot be supported.
- **Licensing, attribution and donations:** mandatory binary verification, notices and support integration.

Follow [open issues](https://github.com/dannydowns-source/nodecast-tv-plus/issues) for development updates. Plans may change.

## Documentation

- [Inherited technical reference](docs/UPSTREAM_TECHNICAL_REFERENCE.md) — server setup, Docker, configuration, security, playback and troubleshooting. Upstream-specific instructions are identified as such.
- [Configuration](docs/CONFIGURATION.md)
- [Upgrade, backup and rollback](docs/UPGRADING.md)
- [Diagnostics](docs/DIAGNOSTICS.md)
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)

## Support the project

NodeCast Enhanced is free and open-source. Optional donations support development, testing and maintenance of this independent fork, not the upstream projects.

[**Support NodeCast Enhanced via PayPal**](https://www.paypal.me/d3cpo647)

Bug reports, suggestions and contributions are equally welcome. [Open an issue](https://github.com/dannydowns-source/nodecast-tv-plus/issues/new) or browse [pull requests](https://github.com/dannydowns-source/nodecast-tv-plus/pulls). Remove credentials, provider URLs and tokens from logs and screenshots before sharing.

## Credits & license

NodeCast Enhanced is independently maintained and based on [NodeCast TV Plus](https://github.com/MikaelKW/nodecast-tv-plus), originally derived from [NodeCast TV](https://github.com/technomancer702/nodecast-tv). Credit belongs to the original contributors as well as contributors to this fork.

Distributed under the [GNU General Public License v3.0](LICENSE). Third-party components retain their respective licenses.

**Release compliance:** verification of the exact FFmpeg and FFprobe binaries, hashes, build configurations, licensing and corresponding source obligations is a mandatory release requirement. The automated fail-closed gate is implemented on staging; exact binary approvals and supporting evidence remain pending in [Issue #1](https://github.com/dannydowns-source/nodecast-tv-plus/issues/1). Existing previews must not be interpreted as proof that this compliance gate has passed.

NodeCast Enhanced is a player only. It does not include, sell or provide television channels or other media. Use only sources you are legally entitled to access.
