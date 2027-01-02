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
| 300.01 | CapabilityIQ | Guarded six-range measurement, distinct exact intervals and globally exclusive evidence enforced; real provider evidence adapter pending |
| 300.02 | Single-connection enforcement | Canonical identity, global exclusive reservation, shared ordinary-media lease and HTTP/FFmpeg integration tested; staged admission barrier and crash journal tested; production route inventory and physical durability pending |
| 300.03 | StreamPilot | Scheduling model and measured runtime slowdown fallback tested |
| 300.04 | BufferIQ / BufferGuard | Buffer model, measured capacity and nonblocking committed segment reads tested |
| 300.05 | Timestamp inventory | Exact interval index and private disk store tested; production integration pending |
| 300.06 | Gap Recovery | Partial range repair, strict replay manifest, serialized transport and exact-object release/byte-bound programme evidence tested; real provider evidence pending |
| 300.07 | Continuous dual playback | Staged authenticated local routes, HLS.js browser adapter, continuous sliding playback with real Chromium and synthetic media tested; production integration, TV and provider pending |
| 300.08 | DriftControl 2.0 | Ramped PiP policy, stale/low-buffer reset and real Chromium media-element controls tested; physical audio/pitch and extended drift measurement pending |
| 300.09 | SmartStart / InstantPlay | Both-local-buffer and actual Chromium player readiness contract tested; production player integration pending |
| 300.10 | FocusSync / audio | Muting order, selected audio and real Chromium pitch/rate property tested; physical audio tests pending |
| 300.11 | QualityGuard | Runtime throughput degradation and low-buffer rate protection tested; actual codec/device telemetry pending |
| 300.12 | FailSafe | Closure quarantine/cancellation and exact-operation recovery through coordinator tested; simulated restart journal recovery tested; real process/power-loss recovery pending |
| 300.13 | Layouts and presets | Internal PiP/side-by-side, main/audio selection and serializable presets tested; owner-scoped layout persistence tested; updated panel browser CI pending |
| 300.14 | Independent controls | Internal per-tile pause, main/audio focus, layout and bounded position observations tested; staged pause/focus/layout UI tested; seek pending |
| 300.15 | SmartRecord | Exact local clip remux and existing recording catalogue integration tested; owner-only staged clip route and recording lifecycle tested; updated panel browser CI and production shared reservation pending |
| 300.16 | Control Centre | Owner-scoped status with layout, main tile, buffer, capture capacity and connection state tested; staged control panel tested; production routes pending |
| 300.17 | Extended provider/stability tests | 24-hour scheduler simulation and short real Chromium sliding playback tested; real 24-hour wall-clock and provider tests pending |
| 300.18 | Windows and Android acceptance | Pending |

## Verification

Run `node --test scripts/burstsync-core-test.js scripts/burstsync-store-test.js scripts/burstsync-replay-test.js scripts/burstsync-capability-test.js scripts/burstsync-ownership-test.js scripts/burstsync-transport-ownership-test.js scripts/burstsync-playback-test.js scripts/burstsync-smartrecord-test.js scripts/burstsync-admission-test.js scripts/burstsync-presets-test.js scripts/burstsync-app-bindings-test.js`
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

### Coordinated playback and presentation checkpoint

The internal playback controller links the admitted session, private store,
two reader windows and local presentation controls. SmartStart requires two
24-second verified contiguous local windows plus both players ready before
starting. Local position observations cannot advance past advertised media,
rewind implicitly or move a paused tile. Acknowledgement and eviction update
the scheduler inventory. Stop signals cancellation immediately; uncertain
closure remains quarantined, and recovery uses the original operation ID and
the trusted adapter callback. The guard now requires a reservation for every
exclusive capture, and permits just one global exclusive reservation even
across different candidate account aliases. This is conservative until alias
independence can be proven.

The owner-scoped local media facade registers only server-created playback
controllers and serves relative HLS manifests/validated segment IDs for the
registered authenticated owner and correct tile. Registration and recovery
are not public endpoints. A real loopback HTTP test uses synthetic auth only;
production must use the application's actual authenticated identity and
enforce lifecycle, request limits and source visibility. A four-minute
virtual-time coordinated playback test uses actual local disk writes,
continuous bounded buffer replenishment and one simulated upstream operation.

DriftControl ramps only the lagging PiP up to 1.20x at 0.04x/sec, never seeks
to conceal missing media, and immediately resets on stale observations, pause,
low buffer, or lack of pitch support. FocusSync mutes both before unmuting the
selected tile; the element adapter sets pitch preservation before acceleration
and fails closed on rejected controls. These tests use synthetic media element
objects, not actual browser or Android media engines. Live A/V pitch, drift,
audio switching latency and decoder compatibility must still be measured.

BufferIQ measures runtime validated capture duration including closure and
storage validation. It may only reduce—not increase—the admitted capture
rate and falls back if measured headroom drops below 2.4x effective capacity.
Committed segment reads now independently pin immutable receipts and do not
wait on incoming FFprobe validation; eviction respects read pins and close
awaits in-flight reads. Manifest updates still serialize against writes; real
wall-clock throughput and memory limits must be validated.

The new primitives remain internal. No production BurstSync controls,
provider admission, or release is enabled. Source-specific proof, complete
ownership lifecycle wiring, actual player integration, recordings, presets
and extended acceptance tests remain.

### Local SmartRecord and layouts checkpoint

Internal SmartRecord can now save a complete exact, contiguous local buffered
clip (up to 120 seconds in this prototype) into the existing recording
catalogue without an additional provider connection. It uses only trusted local
store receipts, verifies segment integrity and matching audio/video stream
signatures, rejects gaps/expired receipts, remuxes through a file-only FFmpeg
concat input and verifies duration and stream signature before publishing a
completed owner-scoped recording. It checks storage headroom, does not reclaim
other recordings, and removes its own failed staging/output. A synthetic test
decodes all 100 frames of a four-second saved clip and checks owner visibility
and insufficient-space/gap refusal. Binary paths must come from the existing
approved media binary policy when integrated. The actual shared recording
manager must coordinate concurrent reservations, storage pressure and crash
cleanup; continuous recording, HEVC/audio variations and Windows testing remain.

The controller now supports stable two-tile PiP and side-by-side layout
preferences, selection of the main picture, independent audio focus and
serializable presets. Changing layout or focus never reorders media identities,
opens a provider connection or seeks playback. The owner-scoped status facade
reports the layout, main tile, measured capture rate and tile buffer state.
Physical layouts, persisted settings, remote controls and actual production
routes are not yet implemented. All new features remain internal staging.

### Browser, staged routes and stronger provider evidence checkpoint

The staged browser adapter uses the application's pinned HLS.js 1.5.7 and two
actual HTML media elements. It accepts only the same-origin, same-session local
manifest pair and restricts HLS requests to that tile's manifest and UUID
segment files. It disables automatic accelerated live catch-up and gap nudges,
observes actual playing fragments and maps programme timestamps within the
active fragment rather than inferring a timeline from elapsed wall time.
Unexpected seeks, timestamp regression/large forward jumps, fatal HLS errors
and failed presentation controls terminate the pair without opening a provider
stream. The shared media control implementation sets mute before audio focus
and preserves pitch before any acceleration; a real browser may still have
platform-dependent audio/codec support.

A staged Express route factory uses injected existing authentication and
owner-bound local media lookup for status, start, position observations,
local media, pause/focus/layout and stop. No endpoint registers a provider
session or accepts upstream URLs, authorization proof or account IDs. The
internal server-owned single-flight runner can prefill and refill an admitted
playback independently of client polling. It cancels promptly and preserves
uncertain upstream closure. Production must still mount the routes under the
existing same-origin/auth middleware, bind live viewer/session leases, enforce
all provider ownership requirements, and manage startup/shutdown; this
checkpoint intentionally does not mount anything in server/index.js.

The real Chromium integration test generates two distinct H.264/AAC MPEG-TS
fixtures, obtains local HLS manifests through the staged routes with synthetic
auth, starts both after verified prefill, and plays beyond the original
24-second window by fetching new segments while the server refills the store.
It checks that both actual players decode frames, map programme positions,
stay within two seconds in this short controlled test, switch audio/rate
properties and independently pause/resume. It also checks unauthenticated and
other-owner route access denial. This is real browser decoding of **synthetic
provider media**, not actual provider behavior, device audio measurements or
a release acceptance test. HLS.js download is SHA-256 pinned by the test.
A separate CI browser job installs Playwright Chromium and runs this test.

Capability admission now requires positive global exclusivity and three
distinct, non-overlapping exact 12-second samples for each channel within
verified replay retention and availability bounds; duplicate or stale samples
cannot satisfy admission. Each replay object has a unique transport object
identity. The trusted provider release inspector must return fresh
account/operation/object-bound proof of zero active connections, not a generic
boolean or a previous object's receipt. Independent programme proof must bind
the exact channel, operation, object, interval and SHA-256 of the actual media.
Reused, expired, mismatched and byte-mutating proofs are rejected. These checks
strengthen the contract but do not manufacture any provider-side evidence.
No source-specific verified provider is currently registered. Ordinary live
playback remains the only supported mode for unverified sources.

### Authenticated admission and viewer lifecycle checkpoint

The staged admission manager accepts only two distinct catalogue channel
selections belonging to a single canonical account. It resolves current
source access on the server, requires a trusted provider registry entry,
holds a global admission barrier across isolated measurement and playback,
and rechecks source permission before each replay object. Unregistered
providers are denied before any replay request. No real provider registry
entry is included.

A durable, exclusive crash marker is written before capture and removed only
after confirmed closure. Uncertain closure, a corrupt marker or failed
cleanup keeps the barrier locked. Restart recovery requires fresh trusted
account- and journal-bound evidence of zero connections. Viewer identity
binds the authenticated user and login session; an expired viewer heartbeat
stops abandoned playback. A confirmed-stop receipt permits ordinary playback
to resume; a failed request cannot authorize fallback. Physical Windows
power-loss durability and complete production process ownership remain
unverified.

The staged client and control panel coordinate admission, readiness, paired
programme position feedback, drift/audio presentation, viewer heartbeats,
pause/resume, picture-in-picture and side-by-side layout, and explicit stop.
There is no production mount, no automatic single-channel fallback and no
provider connection from the browser. The staging CI runs the admission
manager regressions in addition to the existing coverage. Production
authentication middleware, live source-specific provider attestation,
physical Windows/Android acceptance and a sustained 24-hour run remain
release gates.

The current end-to-end Chromium test now exercises the entire staged admission
manager and control panel, automatically feeds both measured programme
positions, plays past the initial window, switches audio/layout, pauses and
resumes a tile, checks different login denial, and obtains a confirmed stop
with the crash marker removed. This is a short real browser test using
synthetic provider fixtures; no real provider or TV is certified.

### Saved layouts, SmartRecord UI and application identity checkpoint

The application-binding adapter now uses the actual NodeCast database interfaces
to resolve visible, unambiguous live catalogue rows from an enabled Xtream
source with a current catalogue import. A source connection revision change
invalidates the derived channel identity even if canonical account grouping
remains unchanged. Admission and every replay operation revalidate the signed-in
viewer. Staged routes use the verified JWT `req.authSession.sid` and security
epoch, not the unrelated Express OIDC session ID. Real provider attestation,
production route mounting and route inventory remain outstanding.

A saved layout retains only PiP/side-by-side, main tile and audio tile. Its
atomic owner-scoped file uses an opaque HMAC filename, persists across logins,
and contains no provider or channel information. The panel now offers save
and restore controls. SmartRecord can save up to 30 seconds of available
complete, already-played local segments via the panel (server cap 120 seconds);
the server derives the range and owner, requires a trusted shared recording
reservation, and accepts at most one export per active session. The exporter
never opens provider media, uses only the approved media binaries passed by
the trusted application, and refuses incomplete or changed footage. Stop
signals upstream cancellation before waiting for any accepted local export
to finish; it releases ordinary playback only after confirmed cleanup.
Retention eviction may make a clip unavailable; playback continues. There is
no continuous recording or production shared reservation integration yet.

Core regressions exercise preset persistence/isolation, real H.264/AAC clip
remux, application binding visibility/revision checks, owner-only clip
admission and stop/record races. The staged Chromium CI test additionally
exercises layout save/restore, local clip export and JWT security-epoch
isolation. No real IPTV provider is supported by this staging checkpoint.

### Provider ownership audit, production discovery and long-session renewal

The production application now exposes authenticated, same-origin,
read-only `GET /api/burstsync/status`. It reports unsupported/single mode
because no real provider has met the admission contract. Ordinary multiview
keeps its existing admission and player lifecycle; it displays the unavailable
status only after a single-connection denial. No production admission,
capture, or recovery endpoint is mounted. There is no environment option
that can override this gate.

Additional source-facing network requests now acquire the shared ordinary
transport lease, including archive conversion, Xtream API calls, M3U
downloads/estimates, EPG downloads and configured-source image requests.
Non-success responses and early parser cleanup cancel owned input.
The audited ordinary media transport is non-pooled and holds the lease until
its socket actually closes. A verified synthetic HTTP fixture confirms
archive, M3U and API paths open zero sockets while the admission barrier is
held; a non-success body is cancelled and the ordinary lease is released.

| Ownership area | Current state |
|---|---|
| Server stream proxy, provider archive, FFmpeg checkpoint | Shared transport guard; regression tested |
| Source metadata, playlist/EPG import, provider image proxy | Shared transport guard; full app regression required |
| Browser direct HLS/native streams and existing direct multiview | Not server-owned; prevent these in a future verified BurstSync operating mode |
| Android native/external clients, provider-side session accounting | Must be positively attested by a supported provider integration |
| Plugins, multiple application processes and host-level ownership | Still require production inventory/enforcement |
| Crash marker | Real child-process termination tested on Linux; Windows CI runs the same test; physical power-loss durability pending |

Capability evidence is no longer limited to the initial fifteen-minute
window. The active session collects independently validated exact prefixes
from its *ordinary serialized replay captures*, assembles strictly contiguous
non-overlapping 12-second samples, bounds the sample history, and requires
three fresh samples for each tile before it requests a fresh trusted provider
contract. Every validated capture contributes its actual measured elapsed
time including closure and validation; missing suffixes do not count. Renewal
must reconfirm account identity, both channels, no extra connections, exact
replay, unchanged retention and availability delay, and adequate throughput.
It cannot improve the admitted capture rate or continue past an expired
contract. Changed/denied proof stops safely. Renewal uses no extra
measurement stream. A two-hour virtual playback regression uses real
bounded disk receipts, and CI additionally runs the same test for 24 virtual
hours. These are accelerated simulations with synthetic provider data, not
a real-time 24-hour run or real provider/device acceptance.

Remaining release blockers: complete end-to-end server/client media ownership
(including direct paths), provider-specific independent proof and trusted
release inspection, real shared recording reservation, real provider and
physical Windows/Android testing, final licensing gate and packaging. A
single-connection provider with ordinary real-time streams only cannot
supply two continuous real-time programmes, and the app must not claim otherwise.

### Exact-media Windows staging packaging checkpoint

The Build 300 validation workflow now invokes the existing reviewed-media
installer workflow only after its four staging jobs pass. It uses the pinned
controlled media, source and review run identities from the existing manifest;
all exact binary, source-evidence, Windows installation/upgrade and Android
build checks remain mandatory. It emits a commit-specific `300-staging-` build
identity, a clearly named staging EXE and SHA-256 receipt as an Actions artifact
only. A failed/absent gate produces no installer. This is not a GitHub release,
provider enablement, real-device acceptance, or completion of Build 300/301.
Production single-connection BurstSync remains unavailable until positively
verified end-to-end provider ownership and replay evidence exist.

### Shared production recorder reservation

The existing permanent recorder now owns a single synchronous writer reservation
shared by separate-connection recording startup, shared DVR (held through
finalization), recent DVR clip export and the internal BurstSync recording
composition seam. The latter returns only the existing catalogue, storage
policy, verified managed absolute media binaries and a scoped callback; it
cannot open media or bypass admission. Shutdown closes new admissions and
waits for outstanding local writer cleanup. No production BurstSync route or
provider attestation is enabled by this change.

### Direct playback descriptor gate

Ordinary Xtream live/movie/series URL resolution, cached authentication and
VOD/series metadata, URL-bearing legacy stream lists, M3U lists, and bounded
live channel responses now check the process-wide exclusive media barrier
immediately before returning the payload. Responses use no-store caching;
an active admission or session returns a non-secret 503 connection_busy
response instead of a provider URL. Non-playback guide and catalogue summary
requests remain available. Regression coverage exercises the actual route
handlers with synthetic catalogue/cache data, including a source lookup
that completes after exclusive admission has begun.

This is a defense-in-depth boundary, not proof of provider exclusivity:
previously delivered URLs, credentials already known to external clients,
other direct media paths, and provider-side release still require positive
verification. No real provider is enabled and no production admission route
is mounted by this change.

### Production channel-pair preflight (DVR remains active)

The authenticated, same-origin `POST /api/burstsync/preflight` accepts only two
catalogue selections. It uses existing database/session bindings to resolve
visible current live channels and confirm conservative same-account identity,
without contacting the provider, allocating a session, or reserving a media
slot. The returned result contains only a generic reason; it does not expose
credentials, account keys, or resolved URLs. All results remain
`supported:false` until an independently verified production provider
adapter and exclusive handoff are implemented.

The ordinary Multiview picker requests this check when DVR owns live playback
or an ordinary secondary is refused by the single-connection limit. Stale
results are ignored; even an unexpected positive result cannot stop DVR,
start a second stream, or invoke admission. This is a production diagnostic
and safe integration prerequisite, not functional dual-provider playback.

### Exclusive managed DVR handoff coordinator

The admission manager now accepts an optional trusted server-owned DVR stop
plan. It is never derived from browser input. A plan must identify the exact
set of currently active ordinary lease tokens, and a trusted provider must
authorize handoff before the barrier is acquired. A changed, foreign, closing
or quarantined lease set prevents the stop. Once acquired, the barrier
rejects new ordinary work and replay reservations until all known ordinary
leases drain. The durable admission marker precedes the stop request.

After local closure, a fresh, account- and journal-bound provider receipt must
independently confirm global exclusivity, zero active provider connections and
closed owned transports. Missing, stale or mismatched receipts retain the
marker and barrier; no replay starts and ordinary playback cannot resume until
trusted recovery proves closure. Successful handoff continues into the same
measured two-channel admission and local playback lifecycle, including final
release before ordinary playback can resume.

This lifecycle is exercised with a synthetic provider and DVR leases. The
application must still bind the stop plan to the authenticated DVR viewer,
protect recording writers and other viewers, and attribute all FFmpeg
checkpoint sockets to that capture. No real provider adapter or production
admission route is enabled, and ordinary DVR behavior is unchanged. A real
provider's authorized exact-range replay and independent closure evidence
remain mandatory.

### Managed media-tool ownership scopes

The production FFmpeg/FFprobe network checkpoint now issues a distinct,
random proxy credential for each spawned tool process. The child process and
all HTTP requests/CONNECT sockets authenticated with its credential retain
ordinary leases in an internal ownership scope. Trusted server code can
snapshot the exact lease tokens for a child, without exposing the credential,
provider URLs, or ownership information to a client. Other children and
legacy unscoped checkpoint traffic cannot be mistaken for that capture.
A child close revokes its credential immediately; already-open transports
keep their leases until actual socket close. A request delayed by destination
validation cannot open a new upstream socket after its scope closes.

This changes the real media-tool network path, not merely status reporting.
Existing outbound destination policy, protocol whitelist, dedicated sockets,
and the global admission barrier still apply. Tests launch two real child
processes using local HTTP and CONNECT fixtures, reject handoff with unrelated
leases, drain the exact remaining ownership scope, and reject a revoked
credential. Existing real FFmpeg/FFprobe checkpoint regression also applies.

The authenticated DVR viewer and recording-reservation composition must
still consume these snapshots before the staged handoff can be mounted.
Local socket attribution is not proof of provider-side release or exclusivity.
No provider is enabled by this change.

### Authenticated managed DVR stop plan and recording protection

The ordinary authenticated timeshift attachment now retains a non-secret
binding to the verified JWT session ID and security epoch. The internal DVR
handoff composition selects only the primary channel's current source revision,
one live capture, and its sole unexpired viewer from that exact login. A
legacy or foreign viewer, shared capture, pending attachment, changed source,
reconnecting capture, or unknown child ownership cannot offer a stop plan.

The recording router supplies the same synchronous writer reservation used by
all permanent, shared-DVR and local-clip recording operations. A busy writer
denies handoff before the exclusive barrier is acquired. The plan revalidates
its exact media-tool lease set before acquiring the barrier, and normal DVR
attachment refuses to add a viewer once the barrier exists. The plan will
stop the capture only after the admission coordinator supplies the matching
account-bound handoff token. It waits boundedly for actual child and socket
closure; the timeout cannot establish closure. Existing temporary-buffer
handoff cleanup applies; permanent recordings are not removed. The recording
reservation is released on success, denial or error.

The normal DVR route and the actual timeshift and recording service composition
are exercised with authenticated synthetic fixtures. This is the production
application stop-plan wiring, but the local BurstSync HTTP admission route is
still not mounted: a trusted provider adapter, global provider exclusivity,
exact timestamped replay evidence and production browser lifecycle binding
remain necessary. Provider compatibility is not asserted by these local tests.

### Production server admission lifecycle

The actual server now composes one application-owned admission manager from
the existing database and verified JWT bindings, the managed media-binary
gate, the shared recording reservation, and the authenticated DVR handoff.
Its local playback router is mounted behind the application's startup,
same-origin and authentication checks. Local manifests and segments are
excluded from HTTP compression just like other playback paths.

The manager initializes its durable marker before plugins, the network
checkpoint and background synchronization. A prior or corrupt marker
retains the exclusive media barrier and is reported as recovery required;
initialization failure prevents startup rather than silently bypassing
ownership. Shutdown closes admission before recording and timeshift teardown.
The data root is the existing application-owned data directory, under
`burstsync`; no existing settings or recordings are migrated.

The production adapter registry remains intentionally empty. Client metadata,
configuration flags and unmanaged media binaries cannot enable admission.
The mounted `/api/burstsync/local/admit` endpoint therefore denies real
provider requests without contacting the provider or interrupting ordinary
DVR, including when the client claims support. The existing read-only
preflight remains non-authorizing. Actual positive production enablement
still requires a reviewed provider adapter, independently measured replay
and closure evidence, and the browser handoff/return lifecycle.

### Browser admission and DVR return

The browser's managed-DVR multiview flow now distinguishes a non-authorizing
attempt offer from actual admission. A reviewed server adapter is necessary
even for the offer; the default registry provides none. The ordinary DVR
remains active while preflight and admission run. The player locks ordinary
playback and suppresses automatic fallback during transfer, and only forgets
its old local capture after the server's explicit DVR-release receipt.
The local dual player is attached only after successful admission with that
receipt. An explicit DVR handoff request cannot silently become an ordinary
admission.

Stop, cancellation and denied admission distinguish an unchanged DVR from a
released DVR and an uncertain release. Automatic single-channel playback
returns only after an explicit safe-resume receipt and only in the same live
view. A lost or uncertain result remains fail-closed. Tests use synthetic
providers and browser fixtures; they do not establish real-provider support
or physical Windows/Android acceptance.

### Reviewed provider protocol reference

The new `burstSyncVerifiedProvider.js` is an opt-in signed proof adapter,
not a claim that Xtream providers implement this protocol. Its reviewed
server-code binding needs two independently pinned Ed25519 public keys and
authenticated **non-media** control-plane exchanges. No source metadata,
configuration flags, or browser request can register one. The provider must
explicitly attest account-specific authorization, exact replay, global
exclusivity and per-object release. An independent time authority must attest
the actual media SHA-256 and exact programme interval. Receipts bind a fresh
random challenge, account, operation, object and exact requested range as
applicable, and expire within five seconds. The same key cannot be used for
both authorities. Replay locators must stay on the authorized HTTPS source
origin, and the existing outbound resolver/pinned transport still applies.

For this reviewed protocol only, the upstream media request carries
`X-NodeCast-Operation` and `X-NodeCast-Object` UUID headers. The control plane
must confirm release of that exact request before the next object opens.
Ordinary/default replay transport sends neither header. A synthetic signed
fixture verifies challenge/identity binding, byte-bound programme evidence,
and serial capture through the existing connection guard. A local HTTP
fixture verifies correlation delivery and closed transport; neither is a
real-provider acceptance test.

There is no registered real-provider binding yet. Before registering one,
obtain the provider's authorization and documented replay, accounting and
independent timestamp proof interfaces; pin their reviewed keys and implement
the actual control-plane exchanges. Standard Xtream active-connection
metadata and archive flags are not substitutes. The runtime remains disabled
for unknown providers, retaining ordinary DVR.

### Automatic release recovery after an admitted session stops

If the first stop cannot prove release, the server keeps the closing entry,
journal and ordinary-media barrier. The authenticated owner's repeated stop
request or the server's lease sweep may retry the original trusted closure
proof. Recovery is serialized and throttled to five seconds per session;
no request starts a new provider capture. A finalized session retains its
existing owner-scoped stop receipt. The browser retries a known released-DVR
session up to five times and exposes a manual Retry release action afterward.
It unlocks ordinary playback only for a positive stopped receipt; a lost
admission response without a known session identifier remains fail-closed.
The browser restores the original channel only when still in the same live
view. These paths do not clear an uncertain crash marker or make an unknown
provider eligible.

### CapabilityIQ automatic passive discovery

The authenticated pair preflight now reads archive flags and retention hints
from the existing visible, current-revision Xtream catalogue. It reports
advertised, inferred, disabled or unknown archive support without treating
any flag or channel suffix as entitlement or replay proof. Ordinary user-
initiated catch-up conversion can now contribute a measured local replay
observation: successfully published, complete local segment duration divided
by elapsed time. Samples are scoped using opaque viewer/session and channel
revision keys, kept in bounded memory for 15 minutes, and never contain provider
credentials or URLs. The observation path accepts nothing from browser input,
does not start new provider requests, and cannot interrupt DVR or enable
admission. Reported minimum conversion rate is not upstream download throughput
or an independent wall-clock timestamp. Sequential active capability tests
remain gated on a reviewed adapter, exact replay/time evidence and positive
provider closure; unknown providers stay in ordinary single-channel playback.
The Multiview picker automatically reports archive hints and locally observed
replay counts without starting another connection.

### Real transport acceptance fixture

The CI core gate now includes `scripts/burstsync-https-provider-test.js`.
An isolated child trusts only an ephemeral test certificate in addition to
its normal CA store, never disables TLS validation, and uses the production
signed adapter and non-pooled replay transport. A loopback HTTPS server
serves generated MPEG-TS from two channels, records the real socket close
events, and signs fixture control-plane receipts. FFprobe validates actual
local TS bytes. The admission manager measures both channels, performs the
managed DVR lease handoff, fills both local playback buffers, serves local
manifests and segments, starts dual playback, and releases the reservation
before an ordinary lease can return. The fixture verifies peak upstream
socket concurrency of one. Only the network destination pin and synthetic
provider/time-authority control plane are fixture-specific. This is a
controlled transport, media and scheduler integration test, not evidence
that any subscribed IPTV service supports the signed protocol.

### Automatic pre-session DVR recovery

A denied admission after confirmed DVR stop can now return an opaque
recovery identifier even when no playback session was registered. The
server sweep serializes retries of the original trusted closure operation
at five-second intervals; it never starts capture or stops a live BurstSync
session. The same authenticated viewer, login and auth epoch can read
the corresponding receipt, which reports closing until both local and
provider closure have been proved, the journal cleared and the admission
barrier ended. Completed receipts expire after 15 minutes and at most 64
are retained. The browser uses the existing bounded automatic retry and
manual Retry release control to resume the original DVR only after a
positive stopped receipt. An absent/lost identifier, unconfirmed DVR stop,
unknown provider or uncertain crash marker remains fail-closed. No provider
compatibility or new capture authorization is inferred from this recovery.

## Engineering checkpoint and next approved milestone

Build 300 is staged for testing, not released or accepted on a real
provider. The last fully verified Windows artifact at this checkpoint is
commit `1436cc5158fb2f15199b4581f5b3dbe9bd1301e2`, workflow
`53291493098` (8 successful jobs, artifact `18462354896`). Pre-session
DVR recovery commit `bdc44e86f4830f967f991d64f4a1ad3d0a4cbd9b`
passed 119 local regressions; its Windows packaging workflow
`53293607521` remains a separate acceptance checkpoint until verified.

The maintainer's latest instruction is to finish Build 300 and move to
the next build; independently unverified physical acceptance and the
public release gate remain open, not waived. Build 304 is requirements
and UI-feedback review. Its additional video/SRT review is explicitly
deferred until supplied; previously approved UI work (issue #4) and all
other approved requirements remain in scope. The engineering sequence
continues into the urgent Build 300.2 playback repair on staging while
these outstanding acceptance items remain tracked:

304 → 300.2 → 302 → 303 → 305 → 305.1 → 306 → 300.1 → 307 → 301 → 308 → 309.

### Build 300.2 — explicit direct transport-stream replay

FormatIQ now accepts an explicitly reviewed and signed finite MPEG-TS
replay locator in addition to the existing finite HLS locator. The
protocol uses a signed `[url,"mpegts"]` locator response for an exact
requested range; the old one-element signed HLS locator is unchanged.
One bounded object is captured as one local TS segment, with the same
non-pooled transport, exact object closure proof, independent digest/time
witness and managed FFprobe duration/keyframe validation. Unknown formats,
missing or stale proof, wrong origins and incomplete ranges still fail
closed. Format selection is never inferred from a file extension, MIME,
Xtream metadata or browser input. No unverified provider entry is added.
SmartRemux, physical playback and actual provider acceptance are not
claimed by this initial direct-TS integration.

### Build 300.2 — SmartRemux local finite MP4 conversion

A reviewed signed replay locator may explicitly return `[url,"mp4"]`.
The adapter denies this format before fetching media unless the trusted
runtime has the existing managed FFmpeg/FFprobe pair. After positive local
socket and provider account release and independent digest-bound programme
time proof of the original object, SmartRemux stream-copies finite MP4
to local MPEG-TS (one H.264 or HEVC video stream, optional aligned AAC).
No transcoding, resolution downgrade, new upstream request or user-supplied
format/URL is used. HLS and direct TS paths remain unchanged.

Private staging is bounded to 32 MiB per input/output object, 30 seconds
of media and timed local processes; input demuxing disables external data
references. The input and result are inspected for codec/profile/raster,
packet count, per-stream relative PTS/DTS, packet durations, keyframe
flags, contiguous presentation coverage and preserved A/V timing. Exact
bitstream packet bytes are not compared because framing changes when
remuxing. Media with unsupported streams, timing changes, discard packets,
gaps or edit/padding changes is rejected; the original media is never
silently replaced with a lower-resolution transcode. The standard TS
store independently probes the resulting segment again, and its normal
integrity digest protects the published bytes. Temporary files are removed.

Controlled local fixtures cover H.264, HEVC, aligned AAC, rejected edits,
and replay authorization/closure. The HTTPS fixture now also exercises
an explicit signed MP4 channel alongside HLS, with real socket closure,
local remux, FFprobe, dual local manifests and automatic DVR lease release.
These are not physical-device playback or actual IPTV provider acceptance.

### Build 300.2 — deterministic browser startup positioning

The SmartRemux staging workflow `53297646377` passed its core, baseline
and Windows regression jobs but failed the real Chromium job with
`unexpected_seek` at startup. Packaging was correctly withheld.

The client now passes the server-reported initial local programme positions
to the browser player. The player waits for the first buffered fragment
matching each anchor, aligns to its first actual buffered point while
paused, and waits for native seeking to finish before starting either tile.
Only an initial alignment within 100 ms of that verified first fragment
boundary is allowed; a delayed native seek event is tolerated only at the
same boundary, before first feedback and within one second of startup.
Larger starting holes are not skipped. After the first observation, any
unexpected seek still ends the session, and the first observation must
also fit elapsed playback time. No upstream connection or proof behavior
has changed. Cache query versions for the browser/client are incremented.

Local regression fixtures exercise paused alignment, pending native seek,
large initial holes, late seeks and an incorrect first programme position.
The full Chromium integration test ran with pinned HLS.js on local
Chromium 158 (the GitHub runner uses Chromium 159); both the prior and
repaired version passed locally, so the intermittent runner failure is
not claimed reproduced or resolved on GitHub until the new gate passes.

### Build 300.2 — measured whole-object scheduling

The browser playhead advances in milliseconds. Asking a provider for a
fractional 4–12 second tail merely to meet a buffer target can be invalid
when the only verified delivery unit is a complete 12-second object.
Admission now marks a channel as whole-range only when every measured
12-second sample was stored as exactly one complete segment. The session
anchors that channel to the verified initial programme grid and requests
only whole aligned 12-second intervals. It may buffer one additional
measured burst above its normal target (at most 48 seconds with the
default policy); it never crosses the replay edge, overlaps stored media
or disregards the existing connection and buffer guard. Flexible HLS
continues to repair exact contiguous prefixes. An incomplete fixed object
is rejected rather than counted or used as a new boundary.

Regression tests cover arbitrary playhead positions, edge/overlap constraints,
rejected partial fixed media and a 24-hour virtual mixed-channel schedule.
The real Chromium control-panel fixture also exercises a mixed HLS and
finite MP4 channel, with actual SmartRemux, local decoded frames, continued
capture beyond the initial buffer and owner-scoped recording/control.
No additional provider adapter is enabled; provider and physical-device
acceptance remain outstanding.
