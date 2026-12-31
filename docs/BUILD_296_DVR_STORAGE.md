# Build 296 automatic Live TV DVR — storage groundwork

Temporary timeshift data remains in the application data directory under
`timeshift` (not the permanent recordings directory).

- Existing 120-minute maximum configured rolling playlist and FFmpeg segment
  rotation are unchanged.
- `NODECAST_TIMESHIFT_MAX_TOTAL_BYTES` defaults to 20 GiB across the understood
  temporary cache namespace, with a configurable maximum of 100 GiB.
- The existing per-capture limit remains separate. The shared cache and disk
  reserve are checked before admitting a new capture and periodically while
  capturing. This is an admission/monitoring threshold, not a filesystem quota:
  writes between samples can temporarily exceed it.
- The filesystem reserve uses the recording-storage policy (5% or 512 MiB,
  whichever is larger, bounded by total capacity).
- On startup and every five minutes during normal server operation, expired
  recognized generations are reclaimed after a two-hour period without file
  updates. Capture admission also runs maintenance. Active and pending capture
  keys are excluded; recent interrupted captures remain recoverable.
- Only known regular files in recognized generation directories with the
  current format marker are eligible. Unknown files, formats, symlinks and
  hard links are preserved. Cleanup never recursively deletes a generation.
  Unrecognized legacy/orphan directories require review, not blanket deletion.
- Cache telemetry is added to the server storage status. A real user-facing
  settings view and native-format automatic playback are still outstanding.

Automatic DVR is deliberately not enabled in this change: current DVR
transcoding caps video at 1080p, and single-provider-connection handoff
requires further verification. No HEVC, live playback or FFmpeg arguments
are modified. Physical-device tests and release licensing checks remain
required before publishing Build 296.
