# Build 300 — BurstSync (internal development)

## Accepted baseline

This branch starts at the cumulative Build 296.3 commit
`e3a9584820e9e3106690d978d5a76340c684e9a3`, which includes Build 299
and the user-accepted 296–299 development baseline. Preserve all existing
playback, DVR, recording, subtitle, guide, preferences and installer behavior.

Danny authorized implementation of the complete 18-stage roadmap. This
checkpoint does **not** enable BurstSync in the application or authorize a
public release. Existing multiview remains unchanged.

## Design contract

One authorized provider account can have only one upstream media operation.
Two tiles consume **local** delayed media. The scheduler may retrieve the
first missing timestamp range for one tile at a time only if the provider
actually offers authorized, faster-than-real-time, timestamp-verifiable replay.
No external streams, TV tuner, provider restriction bypass, extra login,
or invented footage. Real-time-only sources cannot guarantee continuous dual
playback with one upstream connection; fall back safely. Do not advertise
zero gaps or a two-second drift guarantee on unverified providers.

Core admission requires three independently validated measurements per channel,
positive proof of exclusive single-connection availability, matching account and
channel identities, current authorization, exact range proof, available retention,
fresh evidence, and at least 20% effective throughput headroom including handoff.
Mere catchup flags, an EPG icon, elapsed time, or a provider type are insufficient.
No provider probes may run in parallel with existing media.

The account guard reserves the identity across the entire session and each
capture holds its slot until the trusted adapter confirms upstream closure.
Uncertain closure quarantines the slot: **normal live may not resume** until
closure is confirmed, even when BurstSync is cancelled. This is an in-process
foundation, not a cross-process or server-wide enforcement claim. Production
integration must route all upstream paths through the shared account guard
(or prove all other inputs stopped) and handle crashes/restarts and concurrent
clients. Canonical account keys must group duplicate sources/credential aliases
without exposing credentials; the server must derive them, not trust clients.

Timestamp inventory counts only validated locally playable intervals. Overlaps
merge, gaps remain explicit, evictions subtract coverage and historical coverage
is bounded to 120 minutes. The private local storage component enforces byte and segment quotas, explicit eviction,
atomic publication and SHA-256 integrity for every committed segment. Local FFprobe
checks MPEG-TS duration and a first video keyframe. The adapter must still establish
absolute programme timestamps independently; FFprobe alone cannot do that. The
store offers finite diagnostic HLS snapshots and internal per-tile live sliding
manifests of contiguous committed segments. Disk storage and eviction are exercised
through the session orchestration seam using real synthetic test media. StreamPilot picks the
earliest missing range on the least protected channel and never schedules past
the verified replay edge. BufferGuard protects playback and requests fallback
rather than silently skipping a gap. An internal session orchestrator rechecks
authorization, serializes capture, confirms closure, validates actual stored
media, and refuses to credit invalid media. Partial valid ranges are recovered
from the next missing timestamp.

The existing Xtream/M3U replay path is **not** automatically BurstSync-capable.
Xtream replay URLs round to minute precision, existing archive conversion
outputs a relative HLS timeline, and neither proves absolute content timestamps.
The staged HLS replay adapter accepts only finite MPEG-TS playlists with explicit
programme timestamps for every segment. It requests a contiguous exact prefix,
rejects cross-origin requests, encryption, byte ranges, alternate renditions and
redirects, and uses a bounded non-pooled pinned socket that must close before
another object is requested. It also requires independent provider release and
absolute media time proof hooks. Provider PDT is not sufficient proof; production
source-specific evidence collectors and account ownership integration are not
yet implemented. Unsupported or unverified sources must be rejected. Server-side
media authorization, outbound URL security, authentication and release checks
must remain intact.

## Stage ledger

| Stage | Scope | Checkpoint status |
|---|---|---|
| 300.01 | CapabilityIQ | Guarded six-range measurement collector and admission policy tested; real provider evidence adapter pending |
| 300.02 | Single-connection enforcement | Canonical account identity, shared ordinary-media lease barrier and HTTP/FFmpeg transport integration tested; full route inventory, provider proof and crash recovery pending |
| 300.03 | StreamPilot | Initial scheduling model tested |
| 300.04 | BufferIQ / BufferGuard | Initial buffer model tested |
| 300.05 | Timestamp inventory | Exact interval index and private disk store tested; production integration pending |
| 300.06 | Gap Recovery | Partial range repair, strict replay manifest and serialized transport tested; real provider evidence pending |
| 300.07 | Continuous dual playback | Local sliding manifests, protected reader windows and simultaneous synthetic HLS decoding tested; browser/TV integration and actual provider media pending |
| 300.08 | DriftControl 2.0 | Pure 1.00–1.20x policy tested; ramp, pitch and playback integration pending |
| 300.09 | SmartStart / InstantPlay | Pending |
| 300.10 | FocusSync / audio | Pending |
| 300.11 | QualityGuard | Pending |
| 300.12 | FailSafe | Closure quarantine/cancellation tested; production recovery pending |
| 300.13 | Layouts and presets | Pending |
| 300.14 | Independent controls | Pending |
| 300.15 | SmartRecord | Pending |
| 300.16 | Control Centre | Pending |
| 300.17 | Extended provider/stability tests | 24-hour simulated model only; real wall-clock and provider tests pending |
| 300.18 | Windows and Android acceptance | Pending |

## Verification

Run `node --test scripts/burstsync-core-test.js scripts/burstsync-store-test.js scripts/burstsync-replay-test.js scripts/burstsync-capability-test.js scripts/burstsync-ownership-test.js scripts/burstsync-transport-ownership-test.js`
with FFmpeg and FFprobe installed (set BURSTSYNC_FFMPEG and BURSTSYNC_FFPROBE
for non-default absolute paths). The suite includes a
24-hour *virtual-time* scheduler run based on a deterministic authorized 4x
replay provider model. Additional tests capture and store distinct generated MPEG-TS media for two
simulated channels through the session and store, reject invalid/corrupt segments,
and confirm a peak of one simulated upstream operation. These tests do not prove
real provider live media, codec continuity, actual
upstream account behavior, disk throughput, or physical Android/Windows
acceptance. Real 24-hour stability, zero connection violations, zero missing
footage (only when supported), <=2 seconds drift and pitch-preserved acceleration
must be measured with the actual integrated pipeline before acceptance.

The firewall hotfix from Build 296.3 (`35c6fc8c0358`) is carried forward
unchanged. The installer startup health hotfix from `45136fe9c1cf` is also
carried forward; CI exercises both Windows regression scripts.

The ownership foundation now derives opaque HMAC account identities from trusted
resolved Xtream sources, grouping duplicate source rows with the same normalized
hostname and exact username regardless of password, port or path. Unverified
source types and different accounts cannot qualify as a pair. Host aliases are
not proven equivalent. An in-process ordinary-media lease barrier conservatively
blocks exclusive reservations while any ordinary upstream lease remains open,
and blocks ordinary acquisition during any exclusive reservation. Uncertain
ordinary closure retains the lease. Existing normal concurrency is unchanged.
These are isolated tested building blocks, not production route enforcement.
All upstream routes and process lifecycle edges still require integration.
The CapabilityIQ collector serially measures three disjoint exact 12-second
ranges per channel with the same account reservation and operation guard.
Elapsed time includes authorization, storage validation and confirmed upstream
closure; admission adds conservative handoff overhead. Failure or unsupported
source evidence produces single mode, and uncertain closure retains the
quarantined reservation until trusted release proof. Probe media belongs in a
separate private measurement store; do not expose it as the playback timeline.
The collector's ownership inspector must positively verify global exclusivity;
no existing route or provider flag currently satisfies that contract by itself.
Synthetic tests demonstrate the internal seam, not real provider capability.

Next: wire the ordinary-media lease barrier into all upstream routes and implement source-specific trusted provider evidence; integrate shared
account ownership into all existing capture routes;
then local HLS for two tiles and media-based integration tests. No user-visible
BurstSync controls should be enabled until that path is operational. Preserve
the existing FFmpeg/FFprobe release gate and do not publish a public release.

### Shared transport ownership checkpoint

The shared in-process ownership singleton now tracks ordinary child-process
lifetimes at spawnMediaTool (timeshift, network probe, remux, transcode,
subtitle extraction, archive conversion and permanent recording callers using
this helper). The authenticated media-tool HTTP checkpoint independently tracks
outbound HTTP socket and CONNECT tunnel closure, even if the child exits first.
The direct archive, VOD and stream proxy routes mark pinned HTTP requests as
ordinary media; those requests use a dedicated non-pooled socket and retain the
lease until actual socket close. Normal concurrent ordinary media remains
permitted. No production API can reserve the shared guard for BurstSync yet.

Local closure is NOT provider acknowledgement or proof that a different device,
alias, process or server holds no provider connection. Segment-to-segment HLS
gaps also do not prove an ordinary playback session has ended. Before enabling
BurstSync, audit every other network path (including source/API and plugin
calls), wire long-lived session ownership and trusted provider release proof,
and handle process restart/external connections. Do not treat local guard
idleness alone as sufficient admission. Tests exercise actual local HTTP,
TCP, child processes and authenticated HTTP/CONNECT checkpoint denial without
contacting a real provider. The non-pooled media HTTP transport is a deliberate
change; full playback regression and device acceptance remain required.

### Local dual-playback window checkpoint

The private store now supports one internal live reader per channel. Each
manifest starts at a server-selected exact timestamp, publishes only verified
contiguous committed segments, and keeps immutable sequence numbers across
refreshes and eviction. It does not publish ENDLIST, skip gaps, fabricate
footage, or include upstream URLs. Each reader has a fixed target duration,
bounded entry count and independent playback acknowledgement. It protects
advertised and future segments from eviction until an explicit trusted
consumption acknowledgement advances the window, keeping at least two target
durations of consumed history and three target durations of total window
coverage when sliding. A paused reader remains pinned; when quotas or window
limits are reached the store fails closed rather than discarding its media.
An internal controller must later handle the resulting backpressure and
reader lifecycle. No public HTTP endpoint or untrusted client acknowledgements
are wired to these primitives.

New tests cover out-of-order capture and exact gap recovery, independent
reader identities, stable sequence/discontinuity indices, fixed target
duration, bounded publication and safe eviction. A real synthetic test
generates distinct red and blue MPEG-TS clips, validates them with local
FFprobe, publishes two live HLS manifests and concurrently decodes 75 frames
from each using local FFmpeg (more than one segment per reader). This proves
local multi-segment decoding, not continuously refreshed browser playback,
real provider coverage, audio continuity, exact wall-clock drift, or
production account ownership. Those remain release gates.
