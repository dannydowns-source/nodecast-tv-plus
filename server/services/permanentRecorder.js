'use strict';
const fs = require('node:fs/promises');
const { RecordingCatalogue } = require('./recordingCatalogue');
const { authorizeMediaUrl } = require('./mediaAccess');
const { spawnMediaTool } = require('./mediaToolNetwork');
const { resolveFFmpegPath } = require('./ffmpegBinary');
const { FFMPEG_PROTOCOL_WHITELIST } = require('./urlSecurity');

class PermanentRecorder {
    constructor(directory, options = {}) {
        this.catalogue = options.catalogue || new RecordingCatalogue(directory);
        this.authorize = options.authorize || authorizeMediaUrl;
        this.spawn = options.spawn || spawnMediaTool;
        this.ffmpeg = options.ffmpeg || resolveFFmpegPath().path;
        this.storage = options.storage || {};
        this.active = new Map();
        this.starting = false;
    }
    // Internal API: caller must resolve and authorize channel ownership and
    // source visibility from the current server catalogue, not client URLs.
    async start({ title, ownerId, mediaUrl, durationSeconds }) {
        if (this.starting || this.active.size) throw new Error('Recorder busy');
        if (!Number.isSafeInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 86400)
            throw new Error('Invalid recording duration');
        this.starting = true;
        let row;
        try {
            const url = await this.authorize(mediaUrl);
            if (!this.ffmpeg) throw new Error('FFmpeg unavailable');
            const space = await this.catalogue.reclaim(64 * 1024 * 1024, this.storage);
            if (!space.canFit) throw new Error('Insufficient recording storage');
            row = await this.catalogue.create({ title, ownerId });
            await this.catalogue.transition(row.id, 'pending', 'recording');
            const filename = this.catalogue.mediaPath(row.id);
            const child = this.spawn(this.ffmpeg, [
                '-hide_banner', '-nostdin', '-n', '-loglevel', 'error',
                '-rw_timeout', '15000000', '-protocol_whitelist', FFMPEG_PROTOCOL_WHITELIST,
                '-i', url, '-t', String(durationSeconds), '-map', '0:v?', '-map', '0:a?',
                '-c', 'copy', '-f', 'mpegts', filename
            ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
            const job = { child, stopped: false, checking: false, timer: null, killTimer: null };
            this.active.set(row.id, job);
            child.stderr?.on('data', () => {}); // Never log provider credentials.
            let failed = false;
            child.once('error', () => { failed = true; });
            child.once('close', async code => {
                clearInterval(job.timer);
                clearTimeout(job.killTimer);
                try {
                    if (!failed && code === 0 && !job.stopped) {
                        await this.catalogue.transition(row.id, 'recording', 'completed');
                    } else {
                        await this.catalogue.transition(row.id, 'recording', 'failed');
                    }
                } catch {
                    await this.catalogue.transition(row.id, 'recording', 'failed').catch(() => {});
                } finally { this.active.delete(row.id); }
            });
            job.timer = setInterval(async () => {
                if (job.checking || job.stopped) return;
                job.checking = true;
                try {
                    // Account for the growing recording in quota calculations.
                    const stat = await fs.stat(filename).catch(error => {
                        if (error.code === 'ENOENT') return { size: 0 };
                        throw error;
                    });
                    await this.catalogue.transaction(rows => {
                        const current = rows.find(item => item.id === row.id);
                        if (current?.state === 'recording') current.sizeBytes = stat.size;
                    });
                    const result = await this.catalogue.reclaim(64 * 1024 * 1024, this.storage);
                    if (!result.canFit) this.stop(row.id);
                } catch { this.stop(row.id); }
                finally { job.checking = false; }
            }, 2000);
            job.timer.unref?.();
            return { id: row.id, state: 'recording' };
        } catch (error) {
            if (row) {
                await this.catalogue.transition(row.id, 'recording', 'failed').catch(() =>
                    this.catalogue.transition(row.id, 'pending', 'failed').catch(() => {}));
            }
            throw new Error('Unable to start recording');
        } finally { this.starting = false; }
    }
    stop(id) {
        const job = this.active.get(id);
        if (!job || job.stopped) return false;
        job.stopped = true;
        clearInterval(job.timer);
        job.child.kill('SIGTERM');
        job.killTimer = setTimeout(() => job.child.kill('SIGKILL'), 5000);
        job.killTimer.unref?.();
        return true;
    }
    shutdown() {
        for (const id of this.active.keys()) this.stop(id);
    }
}
module.exports = { PermanentRecorder };
