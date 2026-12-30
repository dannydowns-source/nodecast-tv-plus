# NodeCast Enhanced — Implementation Roadmap

**Working branch:** `nodecast-enhanced/timeshift-foundation`  
**Repository:** `dannydowns-source/nodecast-tv-plus`  
**Upstream:** `MikaelKW/nodecast-tv-plus`  
**Product target:** Windows-hosted NodeCast server with browser playback, a native Android TV client, a shared 120-minute rolling live-TV timeshift buffer, a TV-first programme guide, and a persistent DVR recording library with protected-recording storage management.

This document is the project source of truth for milestone scope and acceptance criteria. Percentages are engineering estimates based on implemented scope and available test evidence, not elapsed effort or a claim of release readiness.

## Milestones

| # | Milestone | Scope | Completion |
|---|---|---|---:|
| 1 | Source audit and technical foundation | Verify current branch, map server/player/security/storage/test architecture, document design and acceptance criteria | 100% |
| 2 | Shared rolling timeshift backend | Channel-scoped capture manager, rolling HLS/DVR storage, metadata/index, retention and quota enforcement, restart/reconnect behavior, authenticated APIs, automated tests | 75% |
| 3 | Browser player integration | Live-edge and delayed-playback controls, pause/rewind/resume, seek range and buffer status, graceful fallback when timeshift is unavailable | 80% |
| 4 | Enhanced EPG and TV guide | Programme information upper-left, active live video upper-right, navigable channel/time grid below; browser and Android TV remote-first experiences; provider catch-up | 95% |
| 5 | Saved DVR recordings and storage management | Record and play saved programmes independently of timeshift; disk capacity meter, oldest-first auto-reclamation, protection toggle, configurable storage/reserve limits | 95% |
| 6 | Windows server and installer | Native Windows run mode, bundled/managed FFmpeg, persistent data paths, service/startup option, setup/upgrade/uninstall experience and documentation | 0% |
| 7 | Android TV application | TV-first navigation and playback, remote-control support, server pairing/login, timeshift controls, signed APK build pipeline | 0% |
| 8 | Release validation and delivery | Clean-install tests, Windows and Android playback tests, long-run buffer tests, security/resource tests, release artifacts and user setup guide | 5% |

**Overall progress:** 56.25% (equally weighted engineering estimate, not a release-readiness claim). Browser and catch-up implementation has advanced; real-provider, Windows and Android TV validation remain open.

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

### Enhanced EPG and TV guide (Milestone 4)
- Design an original NodeCast guide using the requested TV-first layout: selected-programme information in the upper-left, an upper-right preview of the currently playing live channel, and the scrollable channel/time grid below.
- Show programme title, channel, start/end time, description, and current/next programme status when supplied by the EPG.
- Highlight the focused programme independently from the currently tuned channel. Browsing programme information should not interrupt playback or start another provider connection.
- Reuse the active player and timeshift lease when switching between full-screen live playback and the guide; do not start a second recording just to show a preview.
- Retain existing EPG group/favourites/search filters, lazy programme loading and virtualized channel rows. Handle empty EPG data and loading states gracefully.
- Support keyboard/D-pad navigation, visible focus, programme selection, channel tuning, returning to full-screen playback, and mobile-friendly layout. Android implementation will reuse the same interaction model in milestone 7.
- Do not copy another application's proprietary interface exactly; create a distinct NodeCast visual treatment.

### Provider catch-up TV (Milestone 4, shared with Android milestone 7)
- Detect Xtream archive capability and retention (tv_archive, tv_archive_duration), and M3U catchup, catchup-days and catchup-source metadata; preserve per-channel identity and provider limits.
- Show a small clock/replay icon next to eligible channel names and archived programme cells; distinguish advertised capability from confirmed programme availability. Provide an appearance toggle and optional catch-up-only filter.
- Per-source settings: type None / Auto / Xtream Codes / Flussonic, archive duration in days (auto or bounded override), signed start-time offset (hours/minutes/seconds), and output format Auto / HLS / MPEG-TS. Support explicit M3U templates where validated.
- Retain past EPG entries for the effective archive window; navigate backward with remote/keyboard, select a past programme to play, restart current programme where supported, and return to live. Handle timezone/DST and provider-specific archive timestamps.
- Use authenticated server-side archive URL resolution, existing outbound network checks and credential redaction. Do not expose raw archive URLs or bypass provider connection limits.
- Test metadata detection, expired and missing archives, offsets, template validation, playback failures, and browser/Android navigation. Provider archive playback is separate from local rolling timeshift and saved DVR storage.
- Reference: TiviMate 5.x community user guide and documented appearance setting; exact 6.x menu parity is not verified. Catch-up-only filtering and explicit format override are NodeCast enhancements.

### Saved DVR recordings and storage management (Milestone 5)
- A dedicated recording library stores completed TV programmes separately from the transient, shared rolling-timeshift buffer. A recording can be scheduled or started explicitly; completed recordings must remain playable after channel changes and a server restart.
- Show a continuously updated percentage and free/total bytes for the actual filesystem where recordings are stored. Also show recording usage, protected usage, and estimated recording headroom (the disk may contain unrelated files). Do not present recording-library usage as the actual disk capacity.
- Allow recording owners/admins to mark and unmark individual saved recordings as protected; preserve the flag across restarts.
- When approaching the configured disk reserve or recording quota, automatically reclaim the oldest eligible completed recording first (by start/creation time, stable ID tie-break). Exclude protected recordings, recordings still in progress, currently playing recordings, and records whose protection/playback state is unknown. Never touch unrelated files or the timeshift buffer through saved-recording reclamation.
- Recheck protection and playback state under a recording-manager lock immediately before deletion, validate that the file belongs to the configured recording directory, and refresh filesystem free-space statistics after each deletion. If insufficient space can be reclaimed, refuse/stop recording safely and show a storage warning rather than deleting protected programmes.
- The initial policy uses a configurable reserve, defaulting to 5% of capacity or 512 MiB, whichever is higher (capped by total disk size). Do not promise a strict quota until eviction and recording-write monitoring are integrated and tested.
- Expose the storage meter and protected-recording control in both browser and Android TV recording-library experiences. The live timeshift controls now report actual free space on the volume containing the timeshift directory; the saved-recording library will measure its own configured storage volume.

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

- Added a duration-based served HLS window that advances media and discontinuity sequences when dropping older complete segments. It leaves FFmpeg's count-based disk cleanup unchanged, so physical retention and byte-based rolling eviction still need work. The maximum is based on summed EXTINF durations, not elapsed wall-clock time across reconnect gaps.
- Added opt-in browser DVR controls, seek within media seekable ranges, Go Live, startup/fatal-error fallback and stale-attachment cleanup. Ordinary live playback remains the default. Local playlist, lease-controller and DVR-controls unit tests passed; a synthetic FFmpeg-generated 12-second HLS playlist was trimmed to 6 seconds and ffprobe verified that duration. The full backend suite, browser end-to-end playback, real IPTV streams, Windows and Android have not been verified.
- Added Milestone 4 at Danny's request: enhanced TV guide with programme information upper-left, live video upper-right and channel/time grid below. Existing delivery milestones are renumbered 5–7. The implementation scope is documented above; guide code has not yet been changed.

- Added server-side viewer lease expiry (default 3 minutes of inactivity, refreshed by authenticated status, playlist and segment requests), automatic idle cleanup and regression tests for abandoned viewers and unauthorized renewal. Reconnect state now waits for a fresh segment instead of incorrectly reporting live from stale buffered media. Playlist indexing refreshes are serialized.
- Added real FFmpeg integration smoke test using the actual media-tool network checkpoint and a synthetic local HTTP HLS source. It verified shared capture across two viewers, a 12-second advertised window, and a decodable recorded segment. Local service tests used injected database/media dependencies in the partial workspace, so production SQLite/auth routes and public IPTV playback remain unverified.
- Added saved DVR recording/storage management as Milestone 5 at Danny's request. Implemented and locally tested a free-space/recording-usage snapshot and safe oldest-first eviction planner that excludes protected, active, playing and unknown-state recordings. The planner does not delete files yet; a persistent recording catalogue, recording workflow and guarded deletion integration remain outstanding. Authenticated timeshift status exposes actual filesystem free space and the browser DVR controls now include a percentage meter. Remaining delivery milestones are renumbered 6–8.

## Archive-to-HLS browser playback

- The guide preserves Xtream archive capability and advertised retention through both catalogue mappings. Unsupported M3U archive modes are not advertised as playable.
- The authenticated POST `/api/archive/sources/:sourceId/start` validates catalogue visibility and archive metadata, resolves the provider URL using server-held credentials, and creates an opaque, owner-scoped conversion session. Arbitrary client URLs are never used.
- The upstream transport stream is fetched through the existing DNS-pinned outbound policy (including redirects) and supplied to FFmpeg over stdin with the input restricted to the pipe protocol and MPEG-TS demuxer. No credential-bearing URLs are passed to FFmpeg or returned to the browser.
- FFmpeg converts to H.264/AAC, publishes atomic four-second HLS EVENT segments, retains them for programme seeking, and adds ENDLIST on completion. The browser starts at time zero and seeks within the generated range; content not yet converted is not seekable.
- Temporary replay files are separate from live timeshift and saved recordings. Limits: two simultaneous conversions, one per authenticated user, 4 GiB output and 16 GiB input per conversion, 256 MiB free-space reserve, one-minute output stall detection and five-minute inactivity expiry, plus application shutdown cleanup. Output limits are sampled and may overshoot by bytes written between checks. A hard server crash may leave temporary directories; crash recovery/cleanup remains a follow-up.
- Conversion requires FFmpeg with libx264 and AAC. Direct Xtream MPEG-TS is supported; HLS-only archive providers, M3U templates and alternative provider URL layouts are not yet supported.
- Run `npm run test:archive`. Includes real FFmpeg local TS fixture conversion, output segment decoding, ownership/limits, blocked redirects, cleanup, route wiring, client cancellation, metadata mapping and archive HLS start-position tests. Full authenticated browser and provider playback still require a deployed installation.
