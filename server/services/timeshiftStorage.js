'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { readRecordingStorage } = require('./recordingStoragePolicy');

const CAPTURE_KEY = /^[a-f0-9]{64}$/;
const GENERATION = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const OWNED_FILENAME = /^(?:capture-format|index\.m3u8(?:\.tmp)?|seg\d{6,12}\.ts(?:\.tmp)?)$/;
const NATIVE_OWNED_FILENAME = /^(?:capture-format|index\.m3u8(?:\.tmp)?|init\.mp4(?:\.tmp)?|seg\d{6,12}\.m4s(?:\.tmp)?)$/;
const RECOVERY_GRACE_MS = 2 * 60 * 60 * 1000;

async function statIfPresent(filename) {
    try { return await fs.lstat(filename); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function plainDirectory(stat) {
    return stat && stat.isDirectory() && !stat.isSymbolicLink();
}

function ownedFile(stat) {
    return stat && stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1;
}

// Only inspect NodeCast's opaque capture/generation namespace. An unknown
// file, hard link, symlink, nested directory or unknown format makes that
// generation ineligible for deletion. Never recurse through unknown paths.
async function inspectGeneration(directory, format, nativeFormat) {
    const directoryStat = await statIfPresent(directory);
    if (!plainDirectory(directoryStat)) return null;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    let bytes = 0;
    let newestMs = directoryStat.mtimeMs;
    let safe = true;
    const files = [];
    for (const entry of entries) {
        const filename = path.join(directory, entry.name);
        const stat = await statIfPresent(filename);
        if (!stat) { safe = false; continue; }
        if (stat.isFile()) bytes += stat.size;
        newestMs = Math.max(newestMs, stat.mtimeMs);
        if (!ownedFile(stat)) safe = false;
        else files.push({ name: entry.name, filename, stat });
    }
    const marker = files.find(file => file.name === 'capture-format');
    const markerValue = marker && marker.stat.size <= 128
        ? await fs.readFile(marker.filename, 'utf8').catch(() => null) : null;
    const pattern = format && markerValue === format ? OWNED_FILENAME
        : nativeFormat && markerValue === nativeFormat ? NATIVE_OWNED_FILENAME : null;
    if (!pattern || files.some(file => !pattern.test(file.name))) safe = false;
    return { directory, bytes, newestMs, safe, files };
}

// No recursive removal: even if a new/unknown file appears, rmdir fails
// instead of deleting it. The service serializes capture admission with the
// sweep and excludes all active and pending keys throughout.
async function removeExpiredGeneration(record, isProtected) {
    if (!record.safe || isProtected()) return false;
    // Delete the marker last, so interrupted cleanup is retryable.
    const files = record.files.slice().sort((a,b) => Number(a.name === 'capture-format') - Number(b.name === 'capture-format'));
    for (const file of files) {
        if (isProtected() || !plainDirectory(await statIfPresent(record.directory))) return false;
        const current = await statIfPresent(file.filename);
        if (!ownedFile(current) || current.ino !== file.stat.ino || current.dev !== file.stat.dev
            || current.size !== file.stat.size || current.mtimeMs !== file.stat.mtimeMs) return false;
        try { await fs.unlink(file.filename); } catch { return false; }
    }
    try { await fs.rmdir(record.directory); return true; } catch { return false; }
}

// Used by the opt-in native capture on known process exit. Do not
// recursively remove a capture root that can contain older generations or
// unrecognized files. The general sweeper handles expired owned remnants.
async function removeOwnedNativeGeneration(directory, nativeFormat) {
    if (!GENERATION.test(path.basename(directory))) return false;
    const record = await inspectGeneration(directory, null, nativeFormat);
    if (!record) return true;
    if (!await removeExpiredGeneration(record, () => false)) return false;
    await fs.rmdir(path.dirname(directory)).catch(() => {});
    return true;
}

async function sweepTimeshiftStorage({
    rootDirectory, format, nativeFormat, isProtected = () => false, now = Date.now(),
    graceMs = RECOVERY_GRACE_MS, maxBytes,
    readCapacity = readRecordingStorage
}) {
    await fs.mkdir(rootDirectory, { recursive: true });
    if (!plainDirectory(await statIfPresent(rootDirectory))) throw new Error('Invalid timeshift storage directory');
    let usedBytes = 0;
    let removedGenerations = 0;
    const keys = await fs.readdir(rootDirectory, { withFileTypes: true });
    for (const entry of keys) {
        if (!CAPTURE_KEY.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) continue;
        const key = entry.name;
        const captureRoot = path.join(rootDirectory, key);
        if (!plainDirectory(await statIfPresent(captureRoot))) continue;
        const generations = await fs.readdir(captureRoot, { withFileTypes: true }).catch(error => {
            if (error.code === 'ENOENT') return [];
            throw error;
        });
        for (const generation of generations) {
            if (!GENERATION.test(generation.name) || !generation.isDirectory() || generation.isSymbolicLink()) continue;
            const directory = path.join(captureRoot, generation.name);
            let record = await inspectGeneration(directory, format, nativeFormat).catch(error => {
                if (error.code === 'ENOENT') return null;
                throw error;
            });
            if (!record) continue;
            if (now - record.newestMs >= graceMs && !isProtected(key)) {
                if (await removeExpiredGeneration(record, () => isProtected(key))) {
                    removedGenerations++;
                    continue;
                }
                record = await inspectGeneration(directory, format, nativeFormat).catch(error => {
                    if (error.code === 'ENOENT') return null;
                    throw error;
                });
                if (!record) continue;
            }
            usedBytes += record.bytes;
        }
        if (!isProtected(key)) await fs.rmdir(captureRoot).catch(() => {});
    }
    const capacity = await readCapacity(rootDirectory);
    return {
        usedBytes, maxBytes, removedGenerations,
        availableBytes: capacity.availableBytes,
        reserveBytes: capacity.reserveBytes,
        canWrite: usedBytes < maxBytes && capacity.availableBytes > capacity.reserveBytes
    };
}

module.exports = { sweepTimeshiftStorage, removeOwnedNativeGeneration, RECOVERY_GRACE_MS };
