'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { resolveFFmpegPath } = require('./ffmpegBinary');

const SEGMENT = /^segment-\d{6}\.ts$/;
const DEFAULTS = Object.freeze({
    maxSessions: 2, maxPerOwner: 1, maxBytes: 4 * 1024 ** 3,
    maxInputBytes: 16 * 1024 ** 3, minFreeBytes: 256 * 1024 ** 2, idleMs: 5 * 60 * 1000,
    stallMs: 60 * 1000, sweepMs: 1000, maxAgeMs: 26 * 60 * 60 * 1000
});

function failure(statusCode, message) {
    return Object.assign(new Error(message), { statusCode });
}

// FFmpeg never receives a network URL, credentials, or access to input-side
// file/network protocols. Only the policy-checked TS response goes into stdin.
// EVENT preserves the whole programme from time zero; ENDLIST is added at EOF.
function buildArchiveArgs({ durationSeconds, skipSeconds = 0 }) {
    return [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-protocol_whitelist', 'pipe', '-f', 'mpegts', '-fflags', '+genpts',
        '-threads', '2', '-i', 'pipe:0',
        '-ss', String(skipSeconds), '-t', String(durationSeconds),
        '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
        '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
        '-threads', '2', '-crf', '23', '-maxrate', '5M', '-bufsize', '10M',
        '-force_key_frames', 'expr:gte(t,n_forced*4)',
        '-c:a', 'aac', '-ac', '2', '-b:a', '128k',
        '-f', 'hls', '-hls_time', '4', '-hls_list_size', '0',
        '-hls_playlist_type', 'event', '-hls_flags', 'independent_segments+temp_file',
        '-hls_segment_filename', 'segment-%06d.ts', 'index.m3u8'
    ];
}

function createArchiveHls(dependencies = {}) {
    const config = { ...DEFAULTS, ...dependencies.config };
    const now = dependencies.now || Date.now;
    const monotonic = dependencies.monotonic || (()=>performance.now());
    const fetchArchive = dependencies.fetchArchive || (async (url, signal) => {
        const { fetchWithPolicy } = require('./outboundSecurity');
        const { configuredSourceUrls } = require('./mediaAccess');
        return fetchWithPolicy(url, { signal }, { allowPrivateHosts: await configuredSourceUrls(), ordinaryMedia: true });
    });
    const spawnProcess = dependencies.spawnProcess || spawn;
    const resolveBinary = dependencies.resolveBinary || (() => resolveFFmpegPath().path);
    const root = dependencies.rootDirectory || os.tmpdir();
    const jobs = new Map();
    let closing = false;
    let sweeper = null;

    function getJob(id, owner) {
        const job = jobs.get(id);
        // Return the same result for absent and other-user session identifiers.
        if (!job || job.owner !== String(owner) || job.closing) throw failure(404, 'Replay session not found');
        return job;
    }

    function safeFile(job, name) {
        if (name !== 'index.m3u8' && !SEGMENT.test(name)) return null;
        const file = path.join(job.dir, name);
        try {
            const stat = fs.lstatSync(file);
            return stat.isFile() && stat.nlink === 1 ? file : null;
        } catch { return null; }
    }

    function readPlaylist(job) {
        const file = safeFile(job, 'index.m3u8');
        if (!file) return null;
        const contents = fs.readFileSync(file, 'utf8');
        if (!contents.startsWith('#EXTM3U')) return null;
        const lines = contents.split(/\r?\n/);
        const names = lines.filter(line => line && !line.startsWith('#'));
        if (!names.length || names.some(name => !SEGMENT.test(name))) return null;
        // Only published, local segment names can reach the client.
        return { contents, names };
    }

    function describe(job) {
        const playlist = job.state === 'failed' ? null : readPlaylist(job);
        return {
            id: job.id,
            state: job.state === 'running' && playlist ? 'ready' : job.state,
            ready: Boolean(playlist) && job.state !== 'failed',
            segmentCount: playlist?.names.length || 0,
            complete: job.state === 'complete'
        };
    }

    async function terminate(job) {
        if (job.closing) return job.closing;
        // Abort the upstream request, and wait for the subprocess to exit
        // before deleting files (particularly important on Windows).
        job.closing = (async () => {
            job.controller.abort();
            if (job.child && !job.exited) {
                job.child.kill('SIGKILL');
            }
            await job.task.catch(() => {});
            try {
                fs.rmSync(job.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
            } finally {
                jobs.delete(job.id);
                if (!jobs.size && sweeper) {
                    clearInterval(sweeper);
                    sweeper = null;
                }
            }
        })();
        return job.closing;
    }

    function fail(job) {
        job.state = 'failed';
        job.controller.abort();
        if (job.child && !job.exited) job.child.kill('SIGKILL');
    }

    async function run(job, url, durationSeconds, skipSeconds, executable) {
        let upstream;
        const started=monotonic();
        try {
            upstream = await fetchArchive(url, job.controller.signal);
            const contentType = upstream.headers?.get('content-type') || '';
            if (!upstream.ok || !upstream.body || /mpegurl|text\/|html|json/i.test(contentType)) {
                await upstream.body?.cancel?.();
                throw new Error('Archive provider did not return transport stream media');
            }
            job.controller.signal.throwIfAborted();
            const input = typeof upstream.body.getReader === 'function' ? Readable.fromWeb(upstream.body) : upstream.body;
            const child = job.child = spawnProcess(executable, buildArchiveArgs({ durationSeconds, skipSeconds }), {
                cwd: job.dir, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true
            });
            const exit = new Promise(resolve => {
                child.once('error', () => { job.exited = true; resolve(-1); });
                child.once('close', code => { job.exited = true; resolve(code); });
            });
            let received = 0;
            let inputLimitExceeded = false;
            const limit = new Transform({
                transform(chunk, _encoding, callback) {
                    received += chunk.length;
                    inputLimitExceeded = received > config.maxInputBytes;
                    callback(inputLimitExceeded ? new Error('Archive input limit exceeded') : null, chunk);
                }
            });
            // An intentional -t stop can cause EPIPE; only a successful FFmpeg
            // exit and an actual ENDLIST make it a completed archive.
            const feeding = pipeline(input, limit, child.stdin, { signal: job.controller.signal })
                .catch(() => {});
            const code = await exit;
            job.controller.abort();
            await feeding;
            if (!job.closing && job.state !== 'failed') {
                const playlist = readPlaylist(job);
                const { bytes, free } = diskUsage(job);
                job.state = code === 0 && !inputLimitExceeded && bytes <= config.maxBytes && free >= config.minFreeBytes
                    && playlist?.contents.includes('#EXT-X-ENDLIST') ? 'complete' : 'failed';
                if(job.state==='complete'&&job.onObservation){
                    // Measure only completed local conversion. Never derive
                    // programme timestamps or upstream release from this output.
                    try{
                        const durations=playlist.contents.split(/\r?\n/).filter(line=>line.startsWith('#EXTINF:'))
                            .map(line=>Number(/^#EXTINF:(\d+(?:\.\d+)?),/.exec(line)?.[1]));
                        if(durations.length===playlist.names.length&&durations.every(d=>Number.isFinite(d)&&d>0&&d<=60)&&
                            new Set(playlist.names).size===playlist.names.length&&playlist.names.every(name=>!!safeFile(job,name))){
                            const mediaMs=durations.reduce((a,b)=>a+b,0)*1000;
                            if(mediaMs<=durationSeconds*1000+4000)
                                job.onObservation({mediaMs,elapsedMs:monotonic()-started});
                        }
                    }catch{/* Passive discovery never affects ordinary playback. */}
                }
            }
        } catch {
            if (!job.closing) fail(job);
        } finally {
            // Never log provider URLs, credentials, or raw FFmpeg stderr.
            job.controller.abort();
            if (job.state === 'failed') {
                // Keep failed status available to the client, not unusable media.
                try { fs.rmSync(job.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
                catch { /* Subsequently retried on session expiry/stop. */ }
            }
        }
    }

    function diskUsage(job) {
        let bytes = 0;
        let segments = 0;
        for (const entry of fs.readdirSync(job.dir)) {
            const stat = fs.lstatSync(path.join(job.dir, entry));
            if (stat.isFile()) bytes += stat.size;
            if (SEGMENT.test(entry)) segments++;
        }
        const disk = fs.statfsSync(job.dir);
        return { bytes, segments, free: disk.bavail * disk.bsize };
    }

    function sweep() {
        const timestamp = now();
        for (const job of jobs.values()) {
            if (job.closing) continue;
            if (timestamp - job.lastAccess >= config.idleMs || timestamp - job.created >= config.maxAgeMs) {
                void terminate(job).catch(() => {});
                continue;
            }
            if (job.state !== 'running') continue;
            try {
                const { bytes, segments, free } = diskUsage(job);
                if (segments > job.segments) {
                    job.segments = segments;
                    job.lastProgress = timestamp;
                }
                if (bytes > config.maxBytes || free < config.minFreeBytes || timestamp - job.lastProgress >= config.stallMs) fail(job);
            } catch { fail(job); }
        }
    }

    function start({ owner, url, durationSeconds, skipSeconds = 0, onObservation = null }) {
        if (closing) throw failure(503, 'Replay is shutting down');
        if (owner == null || !Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 86400 ||
            !Number.isFinite(skipSeconds) || skipSeconds < 0 || skipSeconds >= 60) {
            throw failure(400, 'Invalid replay request');
        }
        if (jobs.size >= config.maxSessions ||
            [...jobs.values()].filter(job => job.owner === String(owner)).length >= config.maxPerOwner) {
            throw failure(429, 'Replay conversion capacity reached. Stop another replay first.');
        }
        const executable = resolveBinary();
        if (!executable) throw failure(503, 'FFmpeg is unavailable');
        const job = {
            id: crypto.randomUUID(), owner: String(owner),
            dir: fs.mkdtempSync(path.join(root, 'nodecast-archive-')),
            controller: new AbortController(), state: 'running',
            onObservation: typeof onObservation==='function'?onObservation:null,
            created: now(), lastAccess: now(), lastProgress: now(), segments: 0
        };
        jobs.set(job.id, job);
        job.task = run(job, url, durationSeconds, skipSeconds, executable);
        if (!sweeper) {
            sweeper = setInterval(sweep, config.sweepMs);
            sweeper.unref();
        }
        return { id: job.id, state: job.state, ready: false };
    }

    function status(id, owner) {
        const job = getJob(id, owner);
        job.lastAccess = now();
        return describe(job);
    }

    function playlist(id, owner) {
        const job = getJob(id, owner);
        job.lastAccess = now();
        if (job.state === 'failed') throw failure(502, 'Replay conversion failed');
        return readPlaylist(job)?.contents.replace('#EXTM3U', '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES') || null;
    }

    function segment(id, owner, name) {
        const job = getJob(id, owner);
        job.lastAccess = now();
        if (job.state === 'failed') throw failure(502, 'Replay conversion failed');
        if (!SEGMENT.test(name)) throw failure(404, 'Replay segment not found');
        const file = safeFile(job, name);
        if (!file) throw failure(404, 'Replay segment not found');
        return file;
    }

    async function stop(id, owner) {
        const job = getJob(id, owner);
        await terminate(job);
    }

    async function shutdown() {
        closing = true;
        if (sweeper) clearInterval(sweeper);
        sweeper = null;
        await Promise.all([...jobs.values()].map(terminate));
    }

    return { start, status, playlist, segment, stop, shutdown, sweep };
}

module.exports = { createArchiveHls, buildArchiveArgs, archiveHls: createArchiveHls() };
