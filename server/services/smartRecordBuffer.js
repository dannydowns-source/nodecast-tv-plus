'use strict';
const fs = require('node:fs/promises');
const { readRecordingStorage } = require('./recordingStoragePolicy');

const MAX_BYTES = 1024 ** 3;
const MAX_SECONDS = 900;

// Capture only a contiguous tail of completed, compatible MPEG-TS segments.
// Native fMP4 requires a separate remux path; never silently downgrade HEVC.
function contiguousBufferTail(playlist) {
    if (typeof playlist !== 'string' || !playlist.startsWith('#EXTM3U') ||
        /#EXT-X-(?:MAP|KEY|BYTERANGE|GAP):?/.test(playlist))
        throw new Error('Compatible DVR buffer required');
    const segments = [];
    let duration = null;
    for (const line of playlist.split(/\r?\n/).map(s => s.trim())) {
        if (line === '#EXT-X-DISCONTINUITY') {
            segments.length = 0;
            duration = null;
        } else if (line.startsWith('#EXTINF:')) {
            duration = Number(line.slice(8).split(',')[0]);
        } else if (line && !line.startsWith('#')) {
            // FFmpeg can write absolute paths to its private local playlist.
            // Only the basename is passed to the authenticated segment resolver.
            const name = line.split(/[\\/]/).pop();
            if (!/^seg\d{6,12}\.ts$/.test(name) || !Number.isFinite(duration) || duration <= 0)
                throw new Error('Invalid DVR segment');
            const sequence = Number(name.slice(3,-3));
            if (segments.length && sequence !== segments.at(-1).sequence + 1) segments.length = 0;
            segments.push({name, sequence, duration});
            duration = null;
        }
    }
    return segments;
}

function selectBufferSegments(playlist, seconds) {
    if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_SECONDS)
        throw new Error('Invalid clip duration');
    const segments = contiguousBufferTail(playlist);
    let elapsed = 0;
    const selected = [];
    for (let i = segments.length - 1; i >= 0; i--) {
        if (elapsed + segments[i].duration > seconds) break;
        selected.unshift(segments[i]);
        elapsed += segments[i].duration;
    }
    if (!selected.length) throw new Error('DVR buffer is not ready');
    return {segments: selected, durationSeconds: elapsed};
}

async function copyBufferSegment({catalogue,timeshift,lease,segment,output,bytes,storage,readStorage,maxBytes}) {
    // A failed copy must never leave a truncated packet in an otherwise
    // playable partial recording. The continuous writer rolls back to bytes.
    const filename = await timeshift.getSegmentPath({...lease, segmentName: segment.name});
    if (!filename) throw new Error('DVR segment expired');
    const before = await fs.lstat(filename);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 ||
        before.size <= 0 || before.size % 188 !== 0 || bytes + before.size > maxBytes)
        throw new Error('Invalid or oversized DVR media');
    const recordings = await catalogue.read();
    const disk = await readStorage(catalogue.directory, {...storage, recordings});
    if (disk.recordingHeadroomBytes < before.size) throw new Error('Insufficient recording storage');
    const input = await fs.open(filename, 'r');
    try {
        const opened = await input.stat();
        if (!opened.isFile() || opened.nlink !== 1 || opened.size !== before.size ||
            opened.ino !== before.ino || opened.dev !== before.dev)
            throw new Error('DVR segment changed');
        const buffer = Buffer.alloc(188 * 1024);
        let copied = 0;
        while (copied < opened.size) {
            const count = Math.min(buffer.length, opened.size - copied);
            const {bytesRead} = await input.read(buffer, 0, count, copied);
            if (bytesRead !== count) throw new Error('DVR segment changed');
            for (let i = 0; i < count; i += 188)
                if (buffer[i] !== 0x47) throw new Error('Invalid MPEG-TS packet');
            let written = 0;
            while (written < count) {
                const result = await output.write(buffer, written, count-written, bytes + copied + written);
                if (!result.bytesWritten) throw new Error('Recording write failed');
                written += result.bytesWritten;
            }
            copied += count;
        }
        return copied;
    } finally { await input.close(); }
}

async function saveRecentDvr({ catalogue, timeshift, lease, seconds, title, ownerId, storage = {},
    readStorage = readRecordingStorage }) {
    const {segments, durationSeconds} = selectBufferSegments(await timeshift.getPlaylist(lease), seconds);
    let row, output, bytes = 0, published = false, ownsOutput = false;
    try {
        row = await catalogue.create({title, ownerId});
        await catalogue.transition(row.id, 'pending', 'recording');
        output = await fs.open(catalogue.mediaPath(row.id), 'wx', 0o600);
        ownsOutput = true;
        for (const segment of segments) {
            bytes += await copyBufferSegment({catalogue,timeshift,lease,segment,output,bytes,storage,readStorage,maxBytes:MAX_BYTES});
            await catalogue.transaction(rows => {
                const current = rows.find(r => r.id === row.id && r.state === 'recording');
                if (!current) throw new Error('Recording state changed');
                current.sizeBytes = bytes;
            });
        }
        await output.sync();
        await output.close(); output = null;
        const result = await catalogue.transition(row.id, 'recording', 'completed');
        published = true;
        return {...result, durationSeconds};
    } finally {
        if (output) await output.close().catch(() => {});
        if (row && !published) {
            // Only remove the new clip's own output; never delete rolling DVR media.
            if (ownsOutput) await fs.unlink(catalogue.mediaPath(row.id)).catch(() => {});
            await catalogue.transition(row.id, 'recording', 'failed').catch(() =>
                catalogue.transition(row.id, 'pending', 'failed').catch(() => {}));
        }
    }
}
module.exports = {contiguousBufferTail, selectBufferSegments, copyBufferSegment, saveRecentDvr};

