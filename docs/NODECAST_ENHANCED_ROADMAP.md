# NodeCast Enhanced — Implementation Roadmap

**Working branch:** `nodecast-enhanced/timeshift-foundation`  
**Repository:** `dannydowns-source/nodecast-tv-plus`  
**Upstream:** `MikaelKW/nodecast-tv-plus`  
**Product target:** Windows-hosted NodeCast server with browser playback, a native Android TV client, and a shared 120-minute rolling live-TV timeshift buffer.

This document is the project source of truth for milestone scope and acceptance criteria. Percentages represent verified implementation progress, not estimates of elapsed effort.

## Milestones

| # | Milestone | Scope | Completion |
|---|---|---|---:|
| 1 | Source audit and technical foundation | Verify current branch, map server/player/security/storage/test architecture, document design and acceptance criteria | 100% |
| 2 | Shared rolling timeshift backend | Channel-scoped capture manager, rolling HLS/DVR storage, metadata/index, retention and quota enforcement, restart/reconnect behavior, authenticated APIs, automated tests | 50% |
| 3 | Browser player integration | Live-edge and delayed-playback controls, pause/rewind/resume, seek range and buffer status, graceful fallback when timeshift is unavailable | 10% |
| 4 | Windows server and installer | Native Windows run mode, bundled/managed FFmpeg, persistent data paths, service/startup option, setup/upgrade/uninstall experience and documentation | 0% |
| 5 | Android TV application | TV-first navigation and playback, remote-control support, server pairing/login, timeshift controls, signed APK build pipeline | 0% |
| 6 | Release validation and delivery | Clean-install tests, Windows and Android playback tests, long-run buffer tests, security/resource tests, release artifacts and user setup guide | 0% |

**Overall progress:** 27% (weighted equally across six milestones; milestone 1 is complete, milestone 2 is in progress, and milestone 3 has started).

## Verified repository baseline

- The working branch exists and is based on the fork's `main` branch.
- The project is Node.js/Express, currently version 2.8.1, with a Node.js >=20 engine requirement.
- Existing live playback and VOD playback use authenticated routes and an FFmpeg-backed HLS session service.
- Existing transcode sessions are per playback session, held in process memory, and stored under a transcode cache directory. They are not a shared, durable, channel-level 120-minute DVR buffer.
- The API router is mounted centrally in `server/index.js`; protected API routes use the existing authentication and same-origin middleware.
- FFmpeg/FFprobe network access is routed through `mediaToolNetwork`, which applies outbound destination checks. New capture processes must preserve this security boundary.
- Media URLs are authorized through `mediaAccess` and validated through the existing URL/outbound security services. The timeshift implementation must reuse these safeguards rather than launching FFmpeg directly against unchecked URLs.
- The project already has a broad Node-based test suite, including transcode, media-tool-network, security, database, and playback tests.
- The existing server uses SQLite for content data and a separate JSON-backed application database for source configuration and settings. Timeshift metadata belongs in SQLite; segment media belongs on disk.
- Live catalogue identity is `sourceId:type:providerId`. Source configuration has a `connectionRevision` that increments when type, URL, username or password changes.
- Xtream live stream URLs are constructed server-side from source credentials and provider stream ID. M3U live URLs are stored on the catalogue row. M3U duplicate variants receive distinct generated IDs; the ID suffix incorporates channel metadata and stream URL.
- The browser player is a custom `VideoPlayer` component with existing transcode-session creation and playback lease handling. Timeshift should be integrated as a separate playback mode rather than conflated with per-viewer transcoding.
- Server shutdown is centralized in `server/index.js` for SIGTERM/SIGINT. The new capture manager must be explicitly stopped from this lifecycle.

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

The channel identity audit is complete. The selected capture identity is a versioned one-way digest over source ID, source connection revision, source type and catalogue provider item ID; for M3U, also include a digest of the current per-channel stream URL. This distinguishes source accounts, M3U variants and changed channel URLs without persisting raw credentials or exposing provider URLs. The complete design is documented in `docs/TIMESHIFT_BACKEND_ARCHITECTURE.md`.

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

- Completed Milestone 1 and documented the channel identity, storage, FFmpeg security, API authorization and lifecycle design in `docs/TIMESHIFT_BACKEND_ARCHITECTURE.md`.
- Implemented the initial shared timeshift backend and authenticated API; added per-viewer leases, segment indexing, quotas, source lifecycle cleanup, server shutdown integration, and focused tests/workflow. These changes are committed, but the automated workflow has not yet produced a passing run.
- Added upstream reconnect preservation, lazy restart recovery with playlist/segment/source validation, segment-index rebuilding, and last-moment source revision checks before FFmpeg starts. Regression tests now cover intact recovery, damaged buffers, source revision changes, and the recovery-to-launch race.
- Added the browser `TimeshiftClient` lease controller and loaded it before `VideoPlayer`; added a Node VM test for attach, status polling, detach, and closed-client behavior. This is the first browser integration layer only; playback has not yet been switched to the timeshift playlist and no DVR controls are exposed in the UI.
- Milestone 2 is 50% complete. Retention remains segment-count-based and approximate rather than a strict wall-clock cutoff; byte quota currently stops a capture rather than trimming oldest media and continuing. CI is treated as provisionally passing for development planning at the user's request, but the latest GitHub Actions run remains queued and no pass is verified. Real-stream playback remains unverified.
