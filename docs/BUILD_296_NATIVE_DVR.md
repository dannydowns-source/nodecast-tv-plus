# Build 296 native HEVC DVR — opt-in backend profile

The authenticated timeshift attach endpoint now accepts the explicit
`profile: "hevc-fmp4"` selection. Omitting it retains the existing
`compatible` H.264 MPEG-TS capture behavior, including existing settings,
recovery and reconnect logic.

The experimental profile:

- Uses the same authorized upstream URL and checkpointed FFmpeg input,
  without an additional probe or parallel preview stream.
- Copies HEVC video into fragmented-MP4 HLS with the hvc1 tag rather than
  re-encoding or scaling; normalizes optional audio to AAC stereo.
- Keeps the existing configured playlist duration and shared storage
  threshold. Long input GOPs may mean a shorter retained window or slower
  startup: copy mode does not create new keyframes.
- Uses the same capture identity so incompatible simultaneous profile
  requests for one channel are rejected rather than opening two recorders.
- Validates the generated native media playlist, retains the initialization
  map when trimming, and rewrites both initialization and fragment URLs to
  the same authenticated viewer lease. Unknown URLs/keys/maps are rejected.
- Uses a separate generation format marker, format-specific cleanup and
  quota accounting. On native recorder exit it fails closed; it does not
  overwrite the initialization file by appending another process. The next
  native attach starts a fresh generation. Older recognized generations
  remain eligible for conservative expiration cleanup.
- Leaves the ordinary browser and Android playback paths unchanged. The
  browser client can explicitly request the profile, but the Live TV UI
  does not select it yet.

Tests cover playlist validation, trimming/map retention, file lease
authorization, profile conflicts, storage cleanup and generated real 4K
HEVC Main 10/AAC media remuxed through the new output arguments and inspected
with FFprobe. The local FFmpeg test was performed with distribution FFmpeg
7.1.6, not the Windows release binary.

Remaining work: connect capability-aware native selection and confirmed
handoff to the player, handle direct fallback with no duplicate upstream,
test real devices, and verify reconnect/codec-change behavior. This is not
automatic DVR readiness or a release. Native remux success is not evidence
that any particular browser or Android device can decode the result.
