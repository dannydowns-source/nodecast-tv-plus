'use strict';

const path = require('node:path');
const NATIVE_FORMAT = 'hevc-copy-fmp4-v1';
const NATIVE_PROFILE = 'hevc-fmp4';
const NATIVE_SEGMENT = /^seg\d{6,12}\.m4s$/;
const INIT_FILENAME = 'init.mp4';
const MAP_LINE = '#EXT-X-MAP:URI="init.mp4"';

// FFmpeg generates this narrow media-playlist dialect, not a master playlist.
// Reject arbitrary URIs, keys, external initialization files and map changes.
function validNativePlaylist(playlist) {
    if (typeof playlist !== 'string') return false;
    const lines = playlist.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines[0] !== '#EXTM3U') return false;
    let map = false;
    let duration = false;
    let count = 0;
    for (const line of lines.slice(1)) {
        if (line === MAP_LINE) {
            if (map || count || duration) return false;
            map = true;
        } else if (/^#EXTINF:\d+(?:\.\d+)?,?$/.test(line)) {
            if (!map || duration || !(Number.parseFloat(line.slice(8)) > 0)) return false;
            duration = true;
        } else if (NATIVE_SEGMENT.test(line)) {
            if (!map || !duration) return false;
            duration = false;
            count++;
        } else if (!/^#EXT-X-(?:(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE):\d+|PROGRAM-DATE-TIME:[0-9T:.+Z-]+|DISCONTINUITY|INDEPENDENT-SEGMENTS|ENDLIST)$/.test(line)) {
            return false;
        }
    }
    return map && count > 0 && !duration;
}

function rewriteNativePlaylist(playlist, mediaUrl) {
    if (!validNativePlaylist(playlist)) return null;
    return playlist.split(/\r?\n/).map(line => {
        const value = line.trim();
        if (value === MAP_LINE) return '#EXT-X-MAP:URI="' + mediaUrl(INIT_FILENAME) + '"';
        return NATIVE_SEGMENT.test(value) ? mediaUrl(value) : line;
    }).join('\n');
}

// Input flags are inherited from the existing checkpointed capture path.
// No separate ffprobe connection is opened by the recorder.
function buildNativeOutputArgs(directory, windowSeconds, segmentSeconds, pathApi = path) {
    // FFmpeg's HLS muxer locates the fMP4 init file by searching the
    // playlist URL for a forward slash, even on Windows. Keep the init
    // file in this capture generation rather than the process cwd.
    const outputPath = filename => pathApi.join(directory, filename).split(pathApi.sep).join('/');
    return [
        '-map', '0:v:0', '-map', '0:a:0?',
        '-c:v', 'copy', '-tag:v', 'hvc1',
        '-c:a', 'aac', '-ac', '2', '-b:a', '128k',
        '-f', 'hls', '-hls_time', String(segmentSeconds),
        '-hls_list_size', String(Math.ceil(windowSeconds / segmentSeconds)),
        '-hls_delete_threshold', '2', '-hls_start_number_source', 'epoch',
        '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', INIT_FILENAME,
        // Do not append across process restarts: a changed init segment can
        // invalidate the earlier fragments. A new generation is required.
        '-hls_flags', 'delete_segments+omit_endlist+program_date_time+temp_file',
        '-hls_segment_filename', outputPath('seg%010d.m4s'),
        outputPath('index.m3u8')
    ];
}

module.exports = {NATIVE_FORMAT,NATIVE_PROFILE,NATIVE_SEGMENT,INIT_FILENAME,MAP_LINE,
    validNativePlaylist,rewriteNativePlaylist,buildNativeOutputArgs};
