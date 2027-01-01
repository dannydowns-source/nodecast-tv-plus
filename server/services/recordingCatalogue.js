'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { readRecordingStorage, planRecordingEviction, isEvictable } = require('./recordingStoragePolicy');
const { randomUUID } = require('node:crypto');

class RecordingCatalogue {
    constructor(directory) {
        this.directory = path.resolve(directory);
        this.filename = path.join(this.directory, 'recordings.json');
        this.tail = Promise.resolve();
        this.playback = new Map();
    }
    async read() {
        let raw;
        try { raw = await fs.readFile(this.filename, 'utf8'); }
        catch (error) { if (error.code === 'ENOENT') return []; throw error; }
        const rows = JSON.parse(raw);
        if (!Array.isArray(rows) || rows.some(row => !row || typeof row.id !== 'string') ||
            new Set(rows.map(row => row.id)).size !== rows.length) {
            throw new Error('Invalid recording catalogue');
        }
        return rows;
    }
    transaction(change) {
        const run = this.tail.then(async () => {
            await fs.mkdir(this.directory, { recursive: true });
            const rows = await this.read();
            const result = await change(rows);
            const temporary = this.filename + '.' + randomUUID() + '.tmp';
            try {
                await fs.writeFile(temporary, JSON.stringify(rows), { flag: 'wx', mode: 0o600 });
                await fs.rename(temporary, this.filename);
            } finally {
                await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
            }
            return result;
        });
        this.tail = run.catch(() => {});
        return run;
    }
    create({ title, ownerId, sourceMode, mediaFormat = "mpegts" }) {
        if (!["mpegts","fmp4"].includes(mediaFormat)) throw new Error("Invalid recording format");
        if (typeof title !== 'string' || !title.trim() || ownerId == null) throw new Error('Missing recording metadata');
        return this.transaction(rows => {
            const row = { id: randomUUID(), title: title.trim(), ownerId, createdAt: Date.now(),
                state: 'pending', protected: false, sizeBytes: 0 };
            if (sourceMode === 'shared-dvr') row.sourceMode = sourceMode;
            if (mediaFormat === 'fmp4') row.mediaFormat = mediaFormat;
            rows.push(row);
            return { ...row };
        });
    }
    // Internal recorder lifecycle; never expose directly as a client mutation.
    transition(id, expected, next, sizeBytes = 0, completion = null) {
        const allowed = { pending: ['recording', 'failed'], recording: ['completed', 'failed'] };
        if (!allowed[expected]?.includes(next) || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
            throw new Error('Invalid recording transition');
        return this.transaction(async rows => {
            const row = rows.find(item => item.id === id);
            if (!row || row.state !== expected) throw new Error('Recording state changed');
            if (next === 'completed') {
                const filename = this.mediaPath(id, row.mediaFormat);
                const stat = await fs.lstat(filename);
                if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0)
                    throw new Error('Invalid recording media');
                sizeBytes = stat.size;
            }
            if (completion !== null) {
                if (next !== 'completed' || row.sourceMode !== 'shared-dvr' ||
                    !['duration','stopped','interrupted','storage-limit','shutdown','scheduled-end'].includes(completion.outcome) ||
                    !Number.isFinite(completion.durationSeconds) || completion.durationSeconds <= 0)
                    throw new Error('Invalid shared recording completion');
                row.outcome = completion.outcome;
                row.durationSeconds = completion.durationSeconds;
            }
            row.state = next;
            row.sizeBytes = sizeBytes;
            row.updatedAt = Date.now();
            return { ...row };
        });
    }
    mediaPath(id, format = "mpegts") {
        if (!["mpegts","fmp4"].includes(format)) throw new Error("Invalid recording format");
        if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
            throw new Error('Invalid recording ID');
        return path.join(this.directory, id + (format === 'fmp4' ? '.mp4' : '.ts'));
    }
    async listFor(actor) {
        if (!actor || actor.id == null) throw new Error('Authentication required');
        return (await this.read()).filter(row => actor.role === 'admin' || row.ownerId === actor.id);
    }
    // All playback callers must acquire a lease before opening the media file.
    acquirePlayback(id, actor) {
        if (!actor || actor.id == null) throw new Error('Authentication required');
        const run = this.tail.then(async () => {
            const row = (await this.read()).find(item => item.id === id);
            if (!row || row.state !== 'completed' || (actor.role !== 'admin' && row.ownerId !== actor.id))
                throw new Error('Recording not found');
            const filename = this.mediaPath(id, row.mediaFormat);
            const stat = await fs.lstat(filename);
            if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Invalid recording media');
            this.playback.set(id, (this.playback.get(id) || 0) + 1);
            let released = false;
            return { filename, mediaFormat:row.mediaFormat || "mpegts", release: () => {
                if (released) return;
                released = true;
                const count = this.playback.get(id) || 0;
                if (count <= 1) this.playback.delete(id);
                else this.playback.set(id, count - 1);
            }};
        });
        this.tail = run.catch(() => {});
        return run;
    }
    // Internal single-manager operation. Do not expose as an unrestricted API.
    async reclaim(incomingBytes, options = {}, statfs = fs.statfs) {
        const removed = [];
        for (;;) {
            const result = await this.transaction(async rows => {
                const recordings = rows.map(row => ({ ...row, inUse: this.playback.has(row.id) }));
                const snapshot = await readRecordingStorage(this.directory, { ...options, recordings }, statfs);
                const plan = planRecordingEviction({ ...options, totalBytes: snapshot.totalBytes,
                    availableBytes: snapshot.availableBytes, recordings, incomingBytes });
                if (!plan.canFit || !plan.evictIds.length) return { done: true, canFit: plan.canFit, reason: plan.reason };
                const id = plan.evictIds[0];
                const index = rows.findIndex(row => row.id === id);
                const row = rows[index];
                if (!row || !isEvictable({ ...row, inUse: this.playback.has(id) }))
                    throw new Error('Recording no longer eligible');
                const filename = this.mediaPath(id, row.mediaFormat);
                const stat = await fs.lstat(filename);
                if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size !== row.sizeBytes)
                    throw new Error('Recording media changed; reclamation stopped');
                await fs.unlink(filename);
                rows.splice(index, 1);
                return { done: false, id };
            });
            if (result.done) return { canFit: result.canFit, reason: result.reason, removed };
            removed.push(result.id);
        }
    }
    // Explicit owner deletion shares the playback/reclamation lock.
    deleteCompleted(id, actor) {
        if (!actor || actor.id == null) throw new Error('Authentication required');
        return this.transaction(async rows => {
            const index = rows.findIndex(row => row.id === id && row.ownerId === actor.id);
            if (index < 0) throw new Error('Recording not found');
            const row = rows[index];
            if (row.state !== 'completed' || row.protected !== false || this.playback.has(id))
                throw new Error('Recording is protected, active, or in use');
            const filename = this.mediaPath(id, row.mediaFormat);
            const stat = await fs.lstat(filename);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size !== row.sizeBytes)
                throw new Error('Recording media changed');
            await fs.unlink(filename);
            rows.splice(index, 1);
            return {deleted:true};
        });
    }
    setProtected(id, value, actor) {
        if (typeof value !== 'boolean' || !actor || actor.id == null) throw new Error('Invalid protection request');
        return this.transaction(rows => {
            const row = rows.find(item => item.id === id);
            if (!row || (actor.role !== 'admin' && row.ownerId !== actor.id)) throw new Error('Recording not found');
            row.protected = value;
            return { ...row };
        });
    }
}
module.exports = { RecordingCatalogue };




