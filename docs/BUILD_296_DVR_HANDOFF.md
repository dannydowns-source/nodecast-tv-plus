# Build 296 DVR handoff groundwork

Normal viewer detach retains its existing idle grace period. The authenticated
detach endpoint now accepts an explicit `releaseImmediately: true` request:

- If other viewer leases remain, the requesting lease is removed, other
  viewers keep playing, and the response reports `upstreamReleased: false`.
- If the requesting lease was the final lease, the service cancels the
  capture's restart/monitor timers, sends SIGTERM, waits for actual process
  exit/close, escalates to SIGKILL if necessary, and only confirms release after
  process termination and temporary capture cleanup.
- An unconfirmed stop returns an error instead of falsely acknowledging
  release. The child remains tracked for authenticated retry. A normal
  non-strict detach continues to behave as before.
- The browser client exposes `closeForHandoff()`: it waits for outstanding
  attach responses and requests immediate release for any late or current
  lease. A shared, network-uncertain or unconfirmed release rejects the
  promise. Callers must not start another provider request on that result.

The current Live TV player has not been switched to this new API or to
automatic DVR in this change. Integration must handle shared viewers,
confirmed pre-admission failures, direct playback fallback and rapid
channel changes without exceeding the provider limit. A local FFmpeg
process exit confirms local input termination, not how quickly every
provider updates its remote account counter. Physical single-connection
testing remains necessary. Native 4K/HEVC DVR is a separate outstanding
requirement. No FFmpeg arguments, playback quality settings or BurstSync
features are changed.
