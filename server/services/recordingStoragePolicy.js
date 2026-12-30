'use strict';

const fs = require('node:fs/promises');

const DEFAULT_RESERVE_PERCENT = 5;
const DEFAULT_MINIMUM_FREE_BYTES = 512 * 1024 * 1024;

function bytes(value, field) {
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(field + ' must be a non-negative safe integer');
    return value;
}

function sumBytes(left, right, field) {
    return bytes(left + right, field);
}

function normalizedRecordings(recordings) {
    if (!Array.isArray(recordings)) throw new TypeError('recordings must be an array');
    const seen = new Set();
    return recordings.map(recording => {
        if (!recording || typeof recording.id !== 'string' || !recording.id.trim() || seen.has(recording.id)) {
            throw new TypeError('recordings must have unique non-empty IDs');
        }
        seen.add(recording.id);
        return {
            ...recording,
            sizeBytes: bytes(recording.sizeBytes, 'recording.sizeBytes')
        };
    });
}

// Only positively identified, completed, unprotected recordings can be
// automatically removed. In-progress recordings and unknown legacy metadata
// are deliberately ineligible, as are any recordings currently being played.
function isEvictable(recording) {
    return recording.state === 'completed'
        && recording.protected === false
        && recording.inUse === false
        && Number.isSafeInteger(recording.createdAt)
        && recording.createdAt >= 0
        && recording.sizeBytes > 0;
}

function recordingStorageSnapshot({
    totalBytes,
    availableBytes,
    recordings = [],
    reservePercent = DEFAULT_RESERVE_PERCENT,
    minimumFreeBytes = DEFAULT_MINIMUM_FREE_BYTES,
    quotaBytes = null
} = {}) {
    totalBytes = bytes(totalBytes, 'totalBytes');
    availableBytes = bytes(availableBytes, 'availableBytes');
    minimumFreeBytes = bytes(minimumFreeBytes, 'minimumFreeBytes');
    if (!totalBytes || availableBytes > totalBytes) throw new RangeError('Invalid disk capacity');
    if (!Number.isFinite(reservePercent) || reservePercent < 0 || reservePercent > 100) {
        throw new RangeError('reservePercent must be between 0 and 100');
    }
    const reserveBytes = Math.min(totalBytes, Math.max(minimumFreeBytes, Math.ceil(totalBytes * reservePercent / 100)));
    if (quotaBytes !== null) quotaBytes = bytes(quotaBytes, 'quotaBytes');
    let recordingBytes = 0;
    let protectedBytes = 0;
    let reclaimableBytes = 0;
    for (const recording of normalizedRecordings(recordings)) {
        recordingBytes = sumBytes(recordingBytes, recording.sizeBytes, 'recordingBytes');
        if (recording.protected === true) protectedBytes = sumBytes(protectedBytes, recording.sizeBytes, 'protectedBytes');
        if (isEvictable(recording)) reclaimableBytes = sumBytes(reclaimableBytes, recording.sizeBytes, 'reclaimableBytes');
    }
    const diskHeadroomBytes = Math.max(0, availableBytes - reserveBytes);
    const quotaHeadroomBytes = quotaBytes === null ? null : Math.max(0, quotaBytes - recordingBytes);
    return {
        totalBytes,
        availableBytes,
        // The meter reports the real filesystem, not just recording usage.
        availablePercent: availableBytes / totalBytes * 100,
        usedPercent: (totalBytes - availableBytes) / totalBytes * 100,
        recordingBytes,
        protectedBytes,
        reclaimableBytes,
        reserveBytes,
        quotaBytes,
        recordingHeadroomBytes: quotaHeadroomBytes === null
            ? diskHeadroomBytes
            : Math.min(diskHeadroomBytes, quotaHeadroomBytes)
    };
}

async function readRecordingStorage(directory, options = {}, statfs = fs.statfs) {
    // bavail is the capacity available to this process (unlike bfree, which
    // may contain filesystem-reserved blocks). BigInt avoids intermediate
    // multiplication overflow; unsupported/missing disk stats fail closed.
    const stats = await statfs(directory, { bigint: true });
    const blockSize = BigInt(stats.bsize);
    const totalBytes = bytes(Number(blockSize * BigInt(stats.blocks)), 'totalBytes');
    const availableBytes = bytes(Number(blockSize * BigInt(stats.bavail)), 'availableBytes');
    return recordingStorageSnapshot({ ...options, totalBytes, availableBytes });
}

/**
 * Plan, but do not execute, reclamation. Apply the oldest eligible recording
 * first. The eventual recording manager must lock and recheck protection,
 * ownership and playback state immediately before each deletion, and read
 * actual filesystem free space again after deletion (do not assume an
 * indexed size is the number of bytes physically reclaimed).
 */
function planRecordingEviction({
    incomingBytes = 0,
    recordings = [],
    ...capacity
} = {}) {
    incomingBytes = bytes(incomingBytes, 'incomingBytes');
    const snapshot = recordingStorageSnapshot({ ...capacity, recordings });
    const diskNeeded = Math.max(0, sumBytes(snapshot.reserveBytes, incomingBytes, 'required disk bytes') - snapshot.availableBytes);
    const quotaNeeded = snapshot.quotaBytes === null ? 0
        : Math.max(0, sumBytes(snapshot.recordingBytes, incomingBytes, 'required quota bytes') - snapshot.quotaBytes);
    const neededBytes = Math.max(diskNeeded, quotaNeeded);
    if (neededBytes === 0) {
        return { canFit: true, neededBytes, estimatedReclaimedBytes: 0, evictIds: [], reason: null };
    }
    const candidates = normalizedRecordings(recordings).filter(isEvictable).sort((a, b) =>
        a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    let estimatedReclaimedBytes = 0;
    const evictIds = [];
    for (const recording of candidates) {
        evictIds.push(recording.id);
        estimatedReclaimedBytes = sumBytes(estimatedReclaimedBytes, recording.sizeBytes, 'estimatedReclaimedBytes');
        if (estimatedReclaimedBytes >= neededBytes) {
            return { canFit: true, neededBytes, estimatedReclaimedBytes, evictIds, reason: null };
        }
    }
    // Avoid pointless data loss when even removing every eligible recording
    // cannot make room. Never propose a protected recording as a fallback.
    return { canFit: false, neededBytes, estimatedReclaimedBytes: 0, evictIds: [], reason: 'INSUFFICIENT_RECLAIMABLE_SPACE' };
}

module.exports = {
    DEFAULT_RESERVE_PERCENT,
    DEFAULT_MINIMUM_FREE_BYTES,
    isEvictable,
    recordingStorageSnapshot,
    readRecordingStorage,
    planRecordingEviction
};
