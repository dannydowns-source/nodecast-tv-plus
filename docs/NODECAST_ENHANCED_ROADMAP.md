# NodeCast Enhanced — Implementation Roadmap

**Working branch:** `nodecast-enhanced/timeshift-foundation`  
**Repository:** `dannydowns-source/nodecast-tv-plus`  
**Upstream:** `MikaelKW/nodecast-tv-plus`  
**Product target:** Windows-hosted NodeCast server with browser playback, a native Android TV client, and a shared 120-minute rolling live-TV timeshift buffer.

This document is the project source of truth for milestone scope and acceptance criteria. Percentages represent verified implementation progress, not estimates of elapsed effort.

## Milestones

| # | Milestone | Scope | Completion |
|---|---|---|---:|
| 1 | Source audit and technical foundation | Verify current branch, map server/player/security/storage/test architecture, document design and acceptance criteria | 25% |
| 2 | Shared rolling timeshift backend | Channel-scoped capture manager, rolling HLS/DVR storage, metadata/index, retention and quota enforcement, restart/reconnect behavior, authenticated APIs, automated tests | 0% |
| 3 | Browser player integration | Live-edge and delayed-playback controls, pause/rewind/resume, seek range and buffer status, graceful fallback when timeshift is unavailable | 0% |
| 4 | Windows server and installer | Native Windows run mode, bundled/managed FFmpeg, persistent data paths, service/startup option, setup/upgrade/uninstall experience and documentation | 0% |
| 5 | Android TV application | TV-first navigation and playback, remote-control support, server pairing/login, timeshift controls, signed APK build pipeline | 0% |
| 6 | Release validation and delivery | Clean-install tests, Windows and Android playback tests, long-run buffer tests, security/resource tests, release artifacts and user setup guide | 0% |

**Overall progress:** 4% (weighted across milestones; milestone 1 is in progress).

## Verified repository baseline

- The working branch exists and is based on the fork's `main` branch.
- The project is Node.js/Express, currently version 2.8.1, with a Node.js >=20 engine requirement.
- Existing live playback and VOD playback use authenticated routes and an FFmpeg-backed HLS session service.
- Existing transcode sessions are per playback session, held in process memory, and stored under a transcode cache directory. They are not a shared, durable, channel-level 120-minute DVR buffer.
- The API router is mounted centrally in `server/index.js`; protected API routes use the existing authentication and same-origin middleware.
- FFmpeg/FFprobe network access is routed through `mediaToolNetwork`, which applies outbound destination checks. New capture processes must preserve this security boundary.
- Media URLs are authorized through `mediaAccess` and validated through the existing URL/outbound security services. The timeshift implementation must reuse these safeguards rather than launching FFmpeg directly against unchecked URLs.
- The project already has a broad Node-based test suite, including transcode, media-tool-network, security, database, and playback tests.
- The existing server uses SQLite for content data and a separate JSON-backed application database for several settings/source records. The final timeshift metadata design must be chosen after checking the current SQLite schema and migration conventions.

## Timeshift design constraints

1. **One capture per channel/source identity**, shared by multiple viewers; do not start one FFmpeg process per viewer.
2. Retain a configurable rolling window with a default maximum of **120 minutes**.
3. Use disk-backed segments and an index so a process restart can recover valid buffered media where possible.
4. Prefer stream copy/remux where safe; use transcoding only when required for a supported playback format.
5. Handle HLS playlists, transport streams and reconnect/discontinuity cases deliberately; do not assume all provider streams have identical formats.
6. Enforce disk quotas and deterministic retention cleanup. Never allow a stalled provider or orphaned process to grow storage without bound.
7. Keep channel identity, source credentials and media URLs out of public responses and routine logs.
8. Authenticate all buffer-control and segment routes and apply the existing media URL authorization and outbound network checkpoint.
9. Ensure one viewer stopping playback does not stop a capture still needed by another viewer.
10. Provide clear states for unavailable, warming up, live edge, delayed, reconnecting and failed capture.

## Initial architecture findings

The current `transcodeSession` service is a useful reference for FFmpeg process lifecycle, HLS segment handling, diagnostics and cleanup, but it is intentionally scoped to individual playback sessions. The new DVR service should be separate from that service and expose a channel-oriented interface to routes and clients.

The first implementation decision still to verify is how channel/source IDs are represented consistently across Xtream and M3U catalogues, including variant channels and source credential revisions. The capture key must be stable across refreshes but must not accidentally combine two different provider accounts or stream variants.

## Acceptance criteria

### Rolling buffer
- A configured channel begins capturing when policy says it should (initial implementation may use on-demand start when the first viewer tunes in).
- Multiple viewers of the same channel share one capture process.
- The buffer exposes a valid seekable range and a live-edge position.
- The oldest media expires automatically so the retained window never exceeds the configured duration, subject to segment-boundary granularity.
- Pause, rewind, resume-to-live and seek work without resetting the shared capture.
- Provider disconnects create explicit discontinuities/recovery behavior rather than silently corrupting the playlist.
- Process restart does not expose stale or incomplete segments as playable media.

### Safety and operations
- Every FFmpeg network input uses `spawnMediaTool` / `mediaToolNetwork`.
- Invalid or unauthorized source URLs are rejected before capture.
- Storage use is bounded and observable.
- Capture processes and timers are stopped cleanly during application shutdown.
- Tests cover concurrency, ownership, retention, restart recovery, invalid URLs, provider interruptions and cleanup.

### Client and delivery
- Existing non-timeshift live playback continues to work.
- Browser playback offers understandable timeshift controls.
- Android TV client supports a remote-first interaction model.
- Windows installation is repeatable on a clean supported Windows machine.
- Release artifacts are built and smoke-tested before being described as installable.

## Change log

- Initial audit started on the development branch. No application behavior has been changed yet; this commit records the verified baseline, design constraints and delivery gates.
