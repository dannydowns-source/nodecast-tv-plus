'use strict';

const {validNativePlaylist, NATIVE_SEGMENT, MAP_LINE} = require('./timeshiftNative');

// FFmpeg owns index.m3u8 and its segment deletion. Trim a separate served
// snapshot, never rewrite its input playlist while the muxer is running.
function trimPlaylist(playlist, windowSeconds, native = false) {
    if (native && !validNativePlaylist(playlist)) return null;
    if (typeof playlist !== 'string' || !Number.isFinite(windowSeconds) || windowSeconds <= 0) return playlist;
    const lines = playlist.split(/\r?\n/).map(line => native ? line.trim() : line);
    const header = [];
    const segments = [];
    let pending = [];
    let duration = 0;
    let readingSegments = false;
    let clock = null;
    for (const line of lines) {
        if (native && line.trim() === MAP_LINE) { header.push(MAP_LINE); continue; }
        if (!readingSegments && /^#EXT(?:M3U|-X-(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE|INDEPENDENT-SEGMENTS|PLAYLIST-TYPE))(?::|$)/.test(line)) {
            header.push(line);
            continue;
        }
        if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) { const t = Date.parse(line.slice(25)); clock = Number.isFinite(t) ? t : null; }
        if (line.startsWith('#EXTINF:')) duration = Number(line.slice(8).split(',')[0]);
        if (line && !line.startsWith('#')) {
            if (!Number.isFinite(duration) || duration <= 0 || !(native ? NATIVE_SEGMENT.test(line.trim()) : /^seg\d{6,12}\.ts$/.test(line.trim().split(/[\\/]/).pop()))) {
                return native ? null : playlist;
            }
            segments.push({ duration, start: clock, lines: [...pending, line] });
            if (clock !== null) clock += duration * 1000;
            pending = [];
            duration = 0;
            readingSegments = true;
        } else {
            pending.push(line);
        }
    }
    let retained = 0;
    let first = segments.length;
    const last = segments.at(-1);
    const edge = last?.start == null ? null : last.start + last.duration * 1000;
    while (first > 0) {
        const candidate = segments[first - 1];
        if (retained + candidate.duration > windowSeconds + 1e-6) break;
        if (edge !== null && candidate.start !== null && edge - candidate.start > windowSeconds * 1000) break;
        retained += segments[--first].duration;
    }
    if (first === 0) return playlist;
    if (first === segments.length) return null;

    function incrementTag(tag, increment) {
        const index = header.findIndex(line => line.startsWith(tag + ':'));
        const previous = index < 0 ? 0 : Number(header[index].slice(tag.length + 1));
        const next = tag + ':' + (previous + increment);
        if (index >= 0) header[index] = next;
        else header.push(next);
    }

    if (segments[first].start !== null && !segments[first].lines.some(line => line.startsWith('#EXT-X-PROGRAM-DATE-TIME:'))) {
        segments[first].lines.unshift('#EXT-X-PROGRAM-DATE-TIME:' + new Date(segments[first].start).toISOString());
    }
    incrementTag('#EXT-X-MEDIA-SEQUENCE', first);
    const removedDiscontinuities = segments.slice(0, first).reduce((count, segment) =>
        count + segment.lines.filter(line => line === '#EXT-X-DISCONTINUITY').length, 0);
    if (removedDiscontinuities) incrementTag('#EXT-X-DISCONTINUITY-SEQUENCE', removedDiscontinuities);
    return [...header, ...segments.slice(first).flatMap(segment => segment.lines), ...pending].join('\n');
}

module.exports = { trimPlaylist };

