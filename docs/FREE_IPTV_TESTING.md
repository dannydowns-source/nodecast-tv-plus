# Free IPTV stream testing

NodeCast Enhanced can be tested with a public M3U source without using a paid IPTV subscription.

## Recommended baseline source

Use the **Nexonic IPTV verified playlist**:

`https://nexonic-technologies.github.io/nexonic-iptv/playlists/verified.m3u`

The playlist maintainer describes this as a collection of broadcaster-provided free-to-air streams and says channels are checked several times daily. Availability, geographic restrictions, and stream formats remain controlled by the individual broadcasters and playlist maintainer. See the project's README and source rules before relying on a particular channel:

- https://github.com/nexonic-technologies/nexonic-iptv
- https://github.com/nexonic-technologies/nexonic-iptv/blob/main/docs/TIERS.md

For a second source, the Free-TV/IPTV project publishes a curated playlist and explicitly limits inclusion to channels officially provided free to the public:

`https://raw.githubusercontent.com/Free-TV/IPTV/master/playlist.m3u8`

Project criteria: https://github.com/Free-TV/IPTV

## Manual test procedure

1. Add the verified M3U playlist as a normal M3U source in NodeCast.
2. Refresh the source and select a channel that is currently playing.
3. Confirm the channel plays normally before enabling timeshift.
4. Attach two browser viewers to the same channel. Confirm they share one capture while retaining separate viewer leases.
5. Let the stream run for at least 10 minutes. Check that the playlist advances and that seeking to an earlier retained segment works.
6. Detach one viewer and confirm the other continues uninterrupted.
7. Detach the final viewer and confirm the configured idle-stop behaviour.
8. Restart the NodeCast server while a capture is active, reattach, and verify recovery only occurs when the saved playlist and every referenced segment are intact.
9. Change or disable the M3U source and verify the old capture cannot continue using the previous source revision.
10. For a longer soak test, leave a channel running for two hours and confirm the retained window stays at or below 120 minutes and disk use remains within the configured quota.

Record the channel name, broadcaster, country, test date, codec, segment duration, and any geo-blocking or playback errors. A public playlist entry is a test candidate, not a guarantee of permanent availability or a blanket redistribution licence.

## Pluto TV

Pluto TV is useful as a separate compatibility experiment, but it is not the baseline test source. Pluto does not publish an official general-purpose M3U playlist, and community integrations have had to adapt to token and playback changes. Do not hard-code expiring session tokens or copied private access URLs into NodeCast tests. Prefer Pluto's official website or apps for ordinary viewing; only test an integration path that is supported and permitted by Pluto's current terms.

## What automated tests cover

The repository's deterministic tests use fake media processes and local fixture files. They validate lifecycle, viewer isolation, recovery, source revisions, and playlist handling without depending on a third-party broadcaster staying online. The public stream procedure above is a separate manual integration/soak test.
