# Provider catch-up (archive)
The TV Guide supports Earlier/Later, previous/next day and Today. Select a completed
programme and choose **Watch catch-up** when available. The green underline and
replay arrow distinguish archive entries from live and upcoming programmes.
Playback uses the separate authenticated archive conversion session, not live DVR.

Xtream archive flags and retention are preferred. A trailing dot or circular
marker is treated as an unconfirmed hint (one day by default; explicit disabled
metadata wins). A provider can still reject an archive request. Catch-up settings
on the programme panel allow a per-browser, per-channel retention override
(0 = off, blank = automatic), and a provider IANA time zone (default UTC).
Offsets are computed for the original programme start so DST is respected.
A manual setting cannot extend a positive provider-advertised retention window.

M3U sources must advertise a catchup-source template using the default or append
mode. Supported placeholders are utc, utcend, duration, lutc and offset in
braces, with seconds as units. Templates are retained server-side and expanded
only for authorized channel URLs on the same origin. Unknown template types,
missing templates and cross-origin destinations are rejected rather than guessed.
Refresh the M3U source to import these attributes.

History is limited to 30 days and available programme data. Successful EPG syncs
retain previously seen, completed programmes for still-present channels, replacing
overlapping records with the provider's current data. NodeCast cannot recover
historic programme listings that the provider never supplied or that were
discarded by older builds. Archive retention remains provider-dependent.
