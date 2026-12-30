'use strict';

// FFmpeg owns index.m3u8 and its segment deletion. Trim a separate served
// snapshot, never rewrite its input playlist while the muxer is running.
function trimPlaylist(playlist, windowSeconds) {
    if (typeof playlist !== 'string' || !Number.isFinite(windowSeconds) || windowSeconds <= 0) return playlist;
    const lines = playlist.split(/\r?\n/);
    const header = [];
    const segments = [];
    let pending = [];
    let duration = 0;
    let readingSegments = false;
    for (const line of lines) {
        if (!readingSegments && /^#EXT(?:M3U|-X-(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE|INDEPENDENT-SEGMENTS|PLAYLIST-TYPE))(?::|$)/.test(line)) {
            header.push(line);
            continue;
        }
        if (line.startsWith('#EXTINF:')) duration = Number(line.slice(8).split(',')[0]);
        if (line && !line.startsWith('#')) {
            if (!Number.isFinite(duration) || duration <= 0 || !/^seg\d{6,12}\.ts$/.test(line.trim().split(/[\\/]/).pop())) {
                return playlist;
            }
            segments.push({ duration, lines: [...pending, line] });
            pending = [];
            duration = 0;
            readingSegments = true;
        } else {
            pending.push(line);
        }
    }
    let retained = 0;
    let first = segments.length;
    // Always retain the newest whole segment, even if a long GOP makes it
    // larger than the requested window.
    while (first > 0 && (first === segments.length || retained + segments[first - 1].duration <= windowSeconds + 1e-6)) {
        retained += segments[--first].duration;
    }
    if (first === 0 || first === segments.length) return playlist;

    function incrementTag(tag, increment) {
        const index = header.findIndex(line => line.startsWith(tag + ':'));
        const previous = index < 0 ? 0 : Number(header[index].slice(tag.length + 1));
        const next = tag + ':' + (previous + increment);
        if (index >= 0) header[index] = next;
        else header.push(next);
    }

    incrementTag('#EXT-X-MEDIA-SEQUENCE', first);
    const removedDiscontinuities = segments.slice(0, first).reduce((count, segment) =>
        count + segment.lines.filter(line => line === '#EXT-X-DISCONTINUITY').length, 0);
    if (removedDiscontinuities) incrementTag('#EXT-X-DISCONTINUITY-SEQUENCE', removedDiscontinuities);
    return [...header, ...segments.slice(first).flatMap(segment => segment.lines), ...pending].join('\n');
}

module.exports = { trimPlaylist };
