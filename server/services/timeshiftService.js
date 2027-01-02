'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { sources, sourceConnectionRevision, dataDir } = require('../db');
const { getDb } = require('../db/sqlite');
const { authorizeMediaUrl } = require('./mediaAccess');
const { spawnMediaTool, mediaToolLeaseTokens } = require('./mediaToolNetwork');
const { guard:mediaGuard }=require('./burstSyncOwnership');
const {dvrViewerBinding,prepareDvrHandoff}=require('./burstSyncDvrHandoff');
const { resolveFFmpegPath } = require('./ffmpegBinary');
const { FFMPEG_PROTOCOL_WHITELIST } = require('./urlSecurity');
const { createCaptureKey } = require('./timeshiftIdentity');
const { trimPlaylist } = require('./timeshiftPlaylist');
const { readRecordingStorage } = require('./recordingStoragePolicy');
const { sweepTimeshiftStorage, removeOwnedNativeGeneration } = require('./timeshiftStorage');
const { confirmChildRelease } = require('./timeshiftHandoff');
const {NATIVE_FORMAT,NATIVE_PROFILE,NATIVE_SEGMENT,INIT_FILENAME,buildNativeOutputArgs} = require('./timeshiftNative');

const SEGMENT_SECONDS = 4;
// Do not append H.264/AAC to old stream-copy generations after an upgrade.
const CAPTURE_FORMAT = 'h264-aac-1080p-v1';
const CAPTURE_FORMAT_FILE = 'capture-format';
const DEFAULT_WINDOW_MINUTES = 120;
const MAX_WINDOW_MINUTES = 120;
const DEFAULT_IDLE_STOP_MS = 60_000;
const DEFAULT_VIEWER_LEASE_MS = 3 * 60_000;
const VIEWER_SWEEP_INTERVAL_MS = 15_000;
const DEFAULT_MAX_ACTIVE_CAPTURES = 4;
const DEFAULT_MAX_CAPTURE_BYTES = 20 * 1024 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 100 * 1024 * 1024 * 1024;
const DEFAULT_TOTAL_CACHE_BYTES = 20 * 1024 * 1024 * 1024;
const QUOTA_CHECK_INTERVAL_MS = 30_000;
const SEGMENT_NAME_PATTERN = /^seg\d{6,12}\.ts$/;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function boundedInteger(value, fallback, maximum) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback;
    return Math.min(parsed, maximum);
}

function getTimeshiftConfig(environment = process.env) {
    const windowMinutes = boundedInteger(
        environment.NODECAST_TIMESHIFT_WINDOW_MINUTES,
        DEFAULT_WINDOW_MINUTES,
        MAX_WINDOW_MINUTES
    );
    const idleStopMs = boundedInteger(
        environment.NODECAST_TIMESHIFT_IDLE_STOP_MS,
        DEFAULT_IDLE_STOP_MS,
        10 * 60 * 1000
    );
    const viewerLeaseMs = boundedInteger(
        environment.NODECAST_TIMESHIFT_VIEWER_LEASE_MS,
        DEFAULT_VIEWER_LEASE_MS,
        15 * 60 * 1000
    );
    const maxActiveCaptures = boundedInteger(
        environment.NODECAST_TIMESHIFT_MAX_CAPTURES,
        DEFAULT_MAX_ACTIVE_CAPTURES,
        16
    );
    const maxCaptureBytes = boundedInteger(
        environment.NODECAST_TIMESHIFT_MAX_BYTES,
        DEFAULT_MAX_CAPTURE_BYTES,
        MAX_CAPTURE_BYTES
    );
    const maxTotalCacheBytes = boundedInteger(
        environment.NODECAST_TIMESHIFT_MAX_TOTAL_BYTES,
        DEFAULT_TOTAL_CACHE_BYTES,
        MAX_CAPTURE_BYTES
    );
    return Object.freeze({
        maxTotalCacheBytes,
        windowMinutes,
        windowSeconds: windowMinutes * 60,
        idleStopMs,
        viewerLeaseMs,
        maxActiveCaptures,
        maxCaptureBytes
    });
}

function buildFfmpegArgs(options = {}) {
    const directory = options.directory;
    const url = options.url;
    const windowSeconds = options.windowSeconds || DEFAULT_WINDOW_MINUTES * 60;
    const playlistPath = path.join(directory, 'index.m3u8');
    const segmentPattern = path.join(directory, 'seg%010d.ts');
    const listSize = Math.ceil(windowSeconds / SEGMENT_SECONDS);
    const inputArgs = [
        '-hide_banner', '-nostdin', '-y', '-loglevel', 'error',
        '-user_agent', USER_AGENT,
        '-rw_timeout', '15000000',
        '-protocol_whitelist', FFMPEG_PROTOCOL_WHITELIST,
        '-i', url
    ];
    if (options.profile === NATIVE_PROFILE) return [...inputArgs,...buildNativeOutputArgs(directory,windowSeconds,SEGMENT_SECONDS)];
    return [
        ...inputArgs,
        // The browser DVR path uses MPEG-TS HLS, where HEVC and some audio
        // codecs are not reliably playable. Normalize in this single shared
        // capture process (no extra provider probe or connection).
        '-map', '0:v:0?', '-map', '0:a:0?',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
        '-pix_fmt', 'yuv420p',
        '-filter_threads', '2', '-threads:v', '4',
        '-vf', "scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        '-maxrate', '8M', '-bufsize', '16M',
        '-force_key_frames', 'expr:gte(t,n_forced*' + SEGMENT_SECONDS + ')',
        '-c:a', 'aac', '-ac', '2', '-b:a', '128k',
        '-f', 'hls',
        '-hls_time', String(SEGMENT_SECONDS),
        '-hls_list_size', String(listSize),
        '-hls_delete_threshold', '2',
        '-hls_start_number_source', 'epoch',
        '-hls_flags', 'append_list+delete_segments+omit_endlist+program_date_time+temp_file',
        '-hls_segment_filename', segmentPattern,
        playlistPath
    ];
}

function safeErrorCode(error) {
    const code = String(error && error.code || '').toUpperCase();
    return /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'CAPTURE_PROCESS_ERROR';
}

function parsePlaylistSegments(playlist, native = false) {
    if (typeof playlist !== 'string') return [];
    const segments = [];
    let durationMs = null;
    let programTimeMs = null;

    for (const line of playlist.split(/\r?\n/)) {
        if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
            const parsed = Date.parse(line.slice(25));
            programTimeMs = Number.isFinite(parsed) ? parsed : null;
        } else if (line.startsWith('#EXTINF:')) {
            const parsed = Number.parseFloat(line.slice(8));
            durationMs = Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 1000) : null;
        } else if (line && !line.startsWith('#') && (native ? NATIVE_SEGMENT.test(line.trim()) : SEGMENT_NAME_PATTERN.test(line.trim().split(/[\\/]/).pop()))) {
            segments.push({
                segmentName: line.trim().split(/[\\/]/).pop(),
                programTimeMs,
                durationMs: durationMs || 0
            });
            if (programTimeMs !== null && durationMs !== null) programTimeMs += durationMs;
            durationMs = null;
        }
    }
    return segments;
}

function parsePlaylistWindow(playlist, native = false) {
    const segments = parsePlaylistSegments(playlist, native);
    const timed = segments.filter(segment => segment.programTimeMs !== null && segment.durationMs > 0);
    return {
        segmentCount: segments.length,
        bufferDurationMs: segments.reduce((sum, segment) => sum + segment.durationMs, 0),
        bufferStartMs: timed.length ? timed[0].programTimeMs : null,
        liveEdgeMs: timed.length
            ? timed[timed.length - 1].programTimeMs + timed[timed.length - 1].durationMs
            : null
    };
}

function createTimeshiftService(dependencies = {}) {
    const getSource = dependencies.getSource || (id => sources.getById(id));
    const getChannel = dependencies.getChannel || ((sourceId, itemId) => getDb().prepare(
        'SELECT item_id, stream_url, data FROM playlist_items WHERE source_id = ? AND type = ? AND item_id = ? LIMIT 1'
    ).get(sourceId, 'live', itemId));
    const authorizeUrl = dependencies.authorizeUrl || authorizeMediaUrl;
    const spawnTool = dependencies.spawnTool || spawnMediaTool;
    const ffmpegPath = dependencies.ffmpegPath === undefined ? resolveFFmpegPath().path : dependencies.ffmpegPath;
    const rootDirectory = dependencies.rootDirectory || path.join(dataDir, 'timeshift');
    const fileSystem = dependencies.fileSystem || fs;
    const config = Object.freeze({ ...getTimeshiftConfig(), ...(dependencies.config || {}) });
    const now = dependencies.now || Date.now;
    const persistSegments = dependencies.persistSegments || ((capture, segments, activeNames) => {
        const db = getDb();
        const insert = db.prepare('INSERT INTO timeshift_segments (capture_key, generation_id, segment_name, program_time_ms, duration_ms, size_bytes, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(capture_key, generation_id, segment_name) DO UPDATE SET program_time_ms = excluded.program_time_ms, duration_ms = excluded.duration_ms, size_bytes = excluded.size_bytes, indexed_at = excluded.indexed_at');
        const remove = db.prepare('DELETE FROM timeshift_segments WHERE capture_key = ? AND generation_id = ? AND segment_name = ?');
        const existing = db.prepare('SELECT segment_name FROM timeshift_segments WHERE capture_key = ? AND generation_id = ?').all(capture.key, capture.generationId);
        const retainedNames = activeNames || new Set(segments.map(segment => segment.segmentName));
        db.transaction(() => {
            for (const segment of segments) {
                insert.run(capture.key, capture.generationId, segment.segmentName, segment.programTimeMs,
                    segment.durationMs, segment.sizeBytes, now());
            }
            for (const row of existing) {
                if (!retainedNames.has(row.segment_name)) remove.run(capture.key, capture.generationId, row.segment_name);
            }
        })();
    });
    const clearSegmentIndex = dependencies.clearSegmentIndex || (captureKey => {
        getDb().prepare('DELETE FROM timeshift_segments WHERE capture_key = ?').run(captureKey);
    });
    const loadCaptureRecord = dependencies.loadCaptureRecord || (captureKey => getDb().prepare(
        'SELECT * FROM timeshift_captures WHERE capture_key = ?'
    ).get(captureKey));
    const persist = dependencies.persist || (record => getDb().prepare(
        'INSERT INTO timeshift_captures (capture_key, source_id, connection_revision, source_type, item_id, generation_id, state, directory_name, started_at, updated_at, error_code) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(capture_key) DO UPDATE SET generation_id = excluded.generation_id, state = excluded.state, directory_name = excluded.directory_name, updated_at = excluded.updated_at, error_code = excluded.error_code'
    ).run(
        record.captureKey, record.sourceId, record.connectionRevision,
        record.sourceType, record.itemId, record.generationId, record.state,
        record.captureKey, record.startedAt, record.updatedAt, record.errorCode
    ));
    const deleteCaptureRecord = dependencies.deleteCaptureRecord || (captureKey => {
        clearSegmentIndex(captureKey);
        getDb().prepare('DELETE FROM timeshift_captures WHERE capture_key = ?').run(captureKey);
    });
    const schedule = dependencies.setTimeout || setTimeout;
    const cancel = dependencies.clearTimeout || clearTimeout;
    const scheduleInterval = dependencies.setInterval || setInterval;
    const cancelInterval = dependencies.clearInterval || clearInterval;
    const captures = new Map();
    const pending = new Map();
    const pendingSources = new Map();
    let shuttingDown = false;
    let storageCheckedAt = -Infinity;
    let storageSnapshot = null;
    let storagePending = null;
    let sweepPending = null;
    let lastSweep = null;
    let maintenanceTimer = null;
    const sweepCache = dependencies.sweepCache || sweepTimeshiftStorage;

    function checkTemporaryStorage() {
        if (sweepPending) return sweepPending;
        // Yield before touching disk so attachChannel can reserve its pending
        // key before this sweep begins. A new capture waits for the same sweep.
        const operation = Promise.resolve().then(() => sweepCache({
            rootDirectory,
            format: CAPTURE_FORMAT,
            nativeFormat: NATIVE_FORMAT,
            maxBytes: config.maxTotalCacheBytes,
            isProtected: key => captures.has(key) || pending.has(key)
        })).then(result => {
            lastSweep = result;
            storageCheckedAt = -Infinity;
            return result;
        }).finally(() => {
            if (sweepPending === operation) sweepPending = null;
        });
        sweepPending = operation;
        return operation;
    }

    function startStorageMaintenance() {
        if (shuttingDown || maintenanceTimer) return;
        const sweep = () => checkTemporaryStorage().catch(() => {
            // Capture admission fails closed if the cache cannot be verified.
            // Failure here must not prevent normal server startup/direct play.
            console.warn('[Timeshift] Temporary cache maintenance could not complete');
        });
        void sweep();
        maintenanceTimer = scheduleInterval(sweep, 5 * 60 * 1000);
        maintenanceTimer.unref?.();
    }

    async function requireTemporaryStorage() {
        let result;
        try { result = await checkTemporaryStorage(); }
        catch {
            const error = new Error('Timeshift storage could not be verified');
            error.statusCode = 503;
            throw error;
        }
        if (!result.canWrite) {
            const error = new Error('Timeshift storage limit or disk reserve reached');
            error.statusCode = 507;
            throw error;
        }
    }

    async function getStorageStatus() {
        if (storagePending) return storagePending;
        if (now() - storageCheckedAt < 15000) return storageSnapshot;
        storagePending = (async () => {
            try {
                await fs.mkdir(rootDirectory, { recursive: true });
                const snapshot = await readRecordingStorage(rootDirectory);
                storageSnapshot = {
                    totalBytes: snapshot.totalBytes,
                    availableBytes: snapshot.availableBytes,
                    availablePercent: snapshot.availablePercent,
                    usedPercent: snapshot.usedPercent,
                    reserveBytes: snapshot.reserveBytes,
                    cacheUsedBytes: lastSweep?.usedBytes ?? null,
                    cacheLimitBytes: config.maxTotalCacheBytes
                };
            } catch {
                // Do not fail playback if filesystem statistics are unavailable.
                storageSnapshot = null;
            }
            storageCheckedAt = now();
            return storageSnapshot;
        })();
        try {
            return await storagePending;
        } finally {
            storagePending = null;
        }
    }

    function statusOf(capture) {
        return {
            captureId: capture.key,
            profile: capture.profile || "compatible",
            state: capture.state,
            startedAt: capture.startedAt,
            viewerCount: capture.viewers.size,
            bufferStartMs: capture.bufferStartMs,
            liveEdgeMs: capture.liveEdgeMs,
            segmentCount: capture.segmentCount,
            bufferDurationMs: capture.bufferDurationMs,
            errorCode: capture.errorCode || null,
            discontinuityCount: capture.discontinuityCount
        };
    }

    function save(capture) {
        persist({
            captureKey: capture.key,
            sourceId: capture.sourceId,
            connectionRevision: capture.connectionRevision,
            sourceType: capture.sourceType,
            itemId: capture.itemId,
            generationId: capture.generationId,
            state: capture.state,
            startedAt: capture.startedAt,
            updatedAt: now(),
            errorCode: capture.errorCode || null
        });
    }

    async function refreshPlaylist(capture) {
        if (capture.stopping || captures.get(capture.key) !== capture || !capture.playlistPath) return;
        if (capture.refreshPromise) return capture.refreshPromise;
        const operation = refreshPlaylistSnapshot(capture);
        capture.refreshPromise = operation;
        try {
            await operation;
        } finally {
            if (capture.refreshPromise === operation) capture.refreshPromise = null;
        }
    }

    async function refreshPlaylistSnapshot(capture) {
        const child = capture.child;
        try {
            const native = capture.profile === NATIVE_PROFILE;
            const playlist = trimPlaylist(await fs.readFile(capture.playlistPath, 'utf8'), config.windowSeconds, native);
            if (native && !await nativeInitReady(capture)) return;
            const parsed = parsePlaylistWindow(playlist, native);
            if (parsed.segmentCount < 1 || capture.stopping || captures.get(capture.key) !== capture) return;
            const segments = parsePlaylistSegments(playlist, native);
            if (playlist !== capture.lastIndexedPlaylist) {
                const indexedNames = new Set();
                const newSegments = [];
                for (const segment of segments) {
                    try {
                        const stat = await fs.stat(path.join(capture.directory, segment.segmentName));
                        if (!stat.isFile()) continue;
                        indexedNames.add(segment.segmentName);
                        if (!capture.indexedSegmentNames.has(segment.segmentName)) {
                            newSegments.push({ ...segment, sizeBytes: stat.size });
                        }
                    } catch {
                        // Ignore a segment that was concurrently retired by FFmpeg.
                    }
                }
                if (capture.stopping || captures.get(capture.key) !== capture) return;
                persistSegments(capture, newSegments, indexedNames);
                capture.indexedSegmentNames = indexedNames;
                capture.lastIndexedPlaylist = indexedNames.size === segments.length ? playlist : null;
            }
            Object.assign(capture, parsed);
            // A previous generation's playable buffer does not mean the
            // upstream has recovered. Wait until this child publishes a new
            // segment, including after a server restart.
            const latestName = segments.at(-1)?.segmentName;
            if (child && capture.child === child && !capture.processEnded
                && latestName && latestName !== capture.lastSegmentBeforeReconnect
                && (capture.state === 'warming_up' || capture.state === 'reconnecting')) {
                capture.state = 'live';
                capture.errorCode = null;
                capture.reconnectAttempt = 0;
                save(capture);
            }
        } catch {
            // The playlist is created asynchronously by FFmpeg during warmup.
        }
    }

    async function enforceCaptureQuota(capture) {
        if (capture.stopping || !capture.directory) return;
        try {
            // Check global pressure even before the first manifest exists.
            let storage;
            try { storage = await checkTemporaryStorage(); } catch {}
            if (!storage?.canWrite && !capture.stopping) {
                await stopCapture(capture, 'storage_limit');
                return;
            }
            const entries = await fs.readdir(capture.directory, { withFileTypes: true });
            // Only reclaim files already retired by the muxer, with a
            // grace period for clients holding an earlier playlist snapshot.
            const manifest = await fs.readFile(capture.playlistPath, 'utf8');
            const native = capture.profile === NATIVE_PROFILE;
            const names = new Set(parsePlaylistSegments(manifest, native).map(s=>s.segmentName));
            const oldest = [...names].sort()[0];
            if (!names.size) return;
            let totalBytes = 0;
            for (const entry of entries) {
                if (!entry.isFile() || !(native ? NATIVE_SEGMENT.test(entry.name) || entry.name === INIT_FILENAME : SEGMENT_NAME_PATTERN.test(entry.name))) continue;
                const filename = path.join(capture.directory, entry.name);
                const stat = await fs.lstat(filename).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
                if (!stat) continue;
                if (!stat.isFile() || stat.nlink !== 1) continue;
                if (entry.name !== INIT_FILENAME && !names.has(entry.name) && Date.now()-stat.mtimeMs > 120000 &&
                    entry.name.localeCompare(oldest) < 0) {
                    const latest = await fs.readFile(capture.playlistPath, 'utf8');
                    if (latest === manifest && !capture.stopping) {
                        try { await fs.unlink(filename); continue; } catch {}
                    }
                }
                totalBytes += stat.size;
            }
            if (totalBytes > config.maxCaptureBytes) await stopCapture(capture, 'storage_limit');

        } catch {
            // A directory can disappear during a reconnect; the next generation owns its quota check.
        }
    }

    function handleProcessEnd(capture, error, closed = false) {
        if (capture.profile === NATIVE_PROFILE && closed) capture.child = null;
        if (capture.processEnded || capture.stopping || shuttingDown || captures.get(capture.key) !== capture) return;
        capture.processEnded = true;
        if (capture.profile === NATIVE_PROFILE) {
            // An fMP4 init file belongs to a single generation; never append
            // after an upstream restart. Report failure and let a confirmed
            // viewer handoff decide whether to open a new capture.
            capture.state = 'failed';
            capture.errorCode = error ? safeErrorCode(error) : 'UPSTREAM_ENDED';
            if (capture.monitorTimer) cancelInterval(capture.monitorTimer);
            capture.monitorTimer = null;
            save(capture);
            return;
        }
        capture.child = null;
        capture.errorCode = error ? safeErrorCode(error) : 'UPSTREAM_ENDED';
        capture.state = 'reconnecting';
        save(capture);
        if (capture.monitorTimer) cancelInterval(capture.monitorTimer);
        capture.monitorTimer = null;
        capture.reconnectAttempt += 1;
        const delay = Math.min(3000 * (2 ** Math.min(capture.reconnectAttempt - 1, 4)), 30000);
        capture.restartTimer = schedule(() => {
            capture.restartTimer = null;
            startProcess(capture).catch(error => {
                if (error && error.statusCode === 409) return;
                capture.state = 'reconnecting';
                capture.errorCode = 'CAPTURE_RESTART_FAILED';
                save(capture);
            });
        }, delay);
        capture.restartTimer.unref && capture.restartTimer.unref();
    }

    async function startProcess(capture) {
        if (shuttingDown || capture.stopping || captures.get(capture.key) !== capture) return;
        if (!ffmpegPath) {
            capture.state = 'unavailable';
            capture.errorCode = 'FFMPEG_NOT_AVAILABLE';
            save(capture);
            return;
        }

        if (capture.reconnectAttempt > 0) capture.discontinuityCount += 1;
        // Keep one generation and its rolling playlist across upstream reconnects.
        // FFmpeg's append_list flag resumes the existing playlist instead of
        // destroying the buffer collected before the interruption.
        if (!capture.generationId) {
            capture.generationId = crypto.randomUUID();
            clearSegmentIndex(capture.key);
            capture.lastIndexedPlaylist = null;
            capture.indexedSegmentNames = new Set();
        }
        const captureRoot = path.join(rootDirectory, capture.key);
        const directory = path.join(captureRoot, capture.generationId);
        await fileSystem.mkdir(directory, { recursive: true });
        if (shuttingDown || capture.stopping || captures.get(capture.key) !== capture) return;
        await fs.writeFile(path.join(directory, CAPTURE_FORMAT_FILE), capture.profile === NATIVE_PROFILE ? NATIVE_FORMAT : CAPTURE_FORMAT, 'utf8');
        if (shuttingDown || capture.stopping || captures.get(capture.key) !== capture) return;
        capture.directory = directory;
        capture.playlistPath = path.join(directory, 'index.m3u8');
        capture.state = capture.reconnectAttempt > 0 ? 'reconnecting' : 'warming_up';
        capture.errorCode = null;
        capture.processEnded = false;
        save(capture);

        if (capture.reconnectAttempt > 0) {
            try {
                const previousPlaylist = await fs.readFile(capture.playlistPath, 'utf8');
                capture.lastSegmentBeforeReconnect = parsePlaylistSegments(previousPlaylist).at(-1)?.segmentName || null;
            } catch {
                capture.lastSegmentBeforeReconnect = null;
            }
        }

        // Revalidate immediately before every FFmpeg launch, including reconnects
        // and persisted-capture recovery. A source may have changed while the
        // capture directory or saved playlist was being inspected.
        const currentSource = await getSource(capture.sourceId);
        if (shuttingDown || capture.stopping || captures.get(capture.key) !== capture) return;
        const sourceStillMatches = currentSource
            && currentSource.enabled
            && currentSource.type === capture.sourceType
            && sourceConnectionRevision(currentSource) === capture.connectionRevision
            && !(currentSource.contentVisibility && currentSource.contentVisibility.live === false);
        if (!sourceStillMatches) {
            const error = new Error('Source changed before the timeshift capture could start');
            error.statusCode = 409;
            await stopCapture(capture, 'source_changed');
            throw error;
        }

        let child;
        try {
            child = spawnTool(ffmpegPath, buildFfmpegArgs({
                url: capture.mediaUrl,
                directory,
                windowSeconds: config.windowSeconds,
                profile: capture.profile
            }), { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        } catch (error) {
            handleProcessEnd(capture, error);
            return;
        }
        capture.child = child;
        if (child.stderr && typeof child.stderr.on === 'function') {
            child.stderr.on('data', () => {
                // FFmpeg stderr may contain provider URLs and credentials; never log it.
            });
        }
        child.once('error', error => handleProcessEnd(capture, error));
        child.once('close', code => {
            const error = code === 0 ? null : Object.assign(new Error('FFmpeg exited'), {
                code: 'FFMPEG_EXIT_' + String(code === null ? 'SIGNAL' : code)
            });
            handleProcessEnd(capture, error, true);
        });
        if (capture.monitorTimer) cancelInterval(capture.monitorTimer);
        capture.monitorTimer = scheduleInterval(() => refreshPlaylist(capture).catch(() => {}), 1000);
        capture.monitorTimer.unref && capture.monitorTimer.unref();
        if (capture.quotaTimer) cancelInterval(capture.quotaTimer);
        capture.quotaTimer = scheduleInterval(() => enforceCaptureQuota(capture).catch(() => {}), QUOTA_CHECK_INTERVAL_MS);
        capture.quotaTimer.unref && capture.quotaTimer.unref();
    }

    async function resolveChannel(sourceIdValue, itemIdValue) {
        const sourceId = Number(sourceIdValue);
        if (!Number.isSafeInteger(sourceId) || sourceId < 1) {
            const error = new Error('Valid sourceId required');
            error.statusCode = 400;
            throw error;
        }
        if (typeof itemIdValue !== 'string' || !itemIdValue.trim() || itemIdValue.length > 512) {
            const error = new Error('Valid channel itemId required');
            error.statusCode = 400;
            throw error;
        }

        const source = await getSource(sourceId);
        if (!source || !source.enabled || !['xtream', 'm3u'].includes(source.type)) {
            const error = new Error('Live TV source is unavailable');
            error.statusCode = 404;
            throw error;
        }
        if (source.contentVisibility && source.contentVisibility.live === false) {
            const error = new Error('Live TV is disabled for this source');
            error.statusCode = 404;
            throw error;
        }

        const channel = await getChannel(sourceId, itemIdValue);
        if (!channel) {
            const error = new Error('Channel not found');
            error.statusCode = 404;
            throw error;
        }

        let mediaUrl;
        if (source.type === 'xtream') {
            const baseUrl = String(source.url || '').replace(/\/+$/, '');
            mediaUrl = baseUrl + '/live/' + encodeURIComponent(source.username || '')
                + '/' + encodeURIComponent(source.password || '')
                + '/' + encodeURIComponent(channel.item_id) + '.m3u8';
        } else {
            mediaUrl = channel.stream_url;
        }
        const authorizedUrl = await authorizeUrl(mediaUrl);
        const connectionRevision = sourceConnectionRevision(source);
        const key = createCaptureKey({
            sourceId,
            connectionRevision,
            sourceType: source.type,
            itemId: String(channel.item_id),
            streamUrl: source.type === 'm3u' ? authorizedUrl : undefined
        });
        return { sourceId, source, channel, mediaUrl: authorizedUrl, connectionRevision, key };
    }

    async function recoverCapture(resolved) {
        // Native generation initialization cannot safely be overwritten.
        if (resolved.profile === NATIVE_PROFILE) return null;
        const record = loadCaptureRecord(resolved.key);
        if (!record) return null;
        const matches = record.source_id === resolved.sourceId
            && record.connection_revision === resolved.connectionRevision
            && record.source_type === resolved.source.type
            && String(record.item_id) === String(resolved.channel.item_id)
            && typeof record.generation_id === 'string'
            && /^[a-f0-9-]{36}$/i.test(record.generation_id)
            && record.directory_name === resolved.key;
        const captureRoot = path.join(rootDirectory, resolved.key);
        const directory = matches ? path.join(captureRoot, record.generation_id) : null;
        const playlistPath = directory ? path.join(directory, 'index.m3u8') : null;
        let playlist = null;
        if (playlistPath) {
            try {
                const format = await fileSystem.readFile(path.join(directory, CAPTURE_FORMAT_FILE), 'utf8');
                if (format === NATIVE_FORMAT) return null;
                const stat = await fileSystem.stat(playlistPath);
                if (format === CAPTURE_FORMAT && stat.isFile()) playlist = await fileSystem.readFile(playlistPath, 'utf8');
            } catch {
                playlist = null;
            }
        }
        const playlistSegments = playlist ? parsePlaylistSegments(playlist) : [];
        const recoveredSegments = [];
        let allSegmentsPresent = playlistSegments.length > 0;
        if (allSegmentsPresent) {
            for (const segment of playlistSegments) {
                try {
                    const stat = await fileSystem.stat(path.join(directory, segment.segmentName));
                    if (!stat.isFile()) {
                        allSegmentsPresent = false;
                        break;
                    }
                    recoveredSegments.push({ ...segment, sizeBytes: stat.size });
                } catch {
                    allSegmentsPresent = false;
                    break;
                }
            }
        }
        const currentSource = matches ? await getSource(resolved.sourceId) : null;
        const sourceStillMatches = currentSource
            && currentSource.enabled
            && currentSource.type === resolved.source.type
            && sourceConnectionRevision(currentSource) === resolved.connectionRevision
            && !(currentSource.contentVisibility && currentSource.contentVisibility.live === false);
        if (!matches || !sourceStillMatches || !allSegmentsPresent) {
            if (matches && sourceStillMatches) {
                await fileSystem.rm(captureRoot, { recursive: true, force: true }).catch(() => {});
                clearSegmentIndex(resolved.key);
            }
            return null;
        }
        // No muxer has been launched for this recovered generation yet.
        // Remove only known FFmpeg temporary files, never completed media.
        for (const entry of await fs.readdir(directory, {withFileTypes:true})) {
            if (!entry.isFile() || !/^(?:index\.m3u8|seg\d{6,12}\.ts)\.tmp$/.test(entry.name)) continue;
            const filename = path.join(directory, entry.name);
            const stat = await fs.lstat(filename).catch(()=>null);
            if (stat?.isFile() && stat.nlink === 1 && now()-stat.mtimeMs > 120000) await fs.unlink(filename).catch(()=>{});
        }
        const servedPlaylist = trimPlaylist(playlist, config.windowSeconds);
        const parsed = parsePlaylistWindow(servedPlaylist);
        const capture = {
            key: resolved.key,
            profile: resolved.profile || "compatible",
            sourceId: resolved.sourceId,
            connectionRevision: resolved.connectionRevision,
            sourceType: resolved.source.type,
            itemId: String(resolved.channel.item_id),
            mediaUrl: resolved.mediaUrl,
            generationId: record.generation_id,
            directory,
            playlistPath,
            state: 'reconnecting',
            startedAt: Number(record.started_at) || now(),
            viewers: new Map(),
            child: null,
            monitorTimer: null,
            quotaTimer: null,
            restartTimer: null,
            idleTimer: null,
            reconnectAttempt: 1,
            processEnded: false,
            stopping: false,
            errorCode: null,
            bufferStartMs: parsed.bufferStartMs,
            liveEdgeMs: parsed.liveEdgeMs,
            segmentCount: parsed.segmentCount,
            bufferDurationMs: parsed.bufferDurationMs,
            discontinuityCount: 0,
            lastIndexedPlaylist: servedPlaylist,
            indexedSegmentNames: new Set(parsePlaylistSegments(servedPlaylist).map(segment => segment.segmentName))
        };
        persistSegments(capture, recoveredSegments.filter(segment => capture.indexedSegmentNames.has(segment.segmentName)), capture.indexedSegmentNames);
        captures.set(capture.key, capture);
        save(capture);
        try {
            await startProcess(capture);
            return capture;
        } catch (error) {
            // A source may change after recovery validation but before FFmpeg starts.
            // Do not leave a failed in-memory capture or stale persisted record behind.
            if (captures.get(capture.key) === capture) {
                await stopCapture(capture, 'source_changed').catch(() => {});
            }
            throw error;
        }
    }

    async function createCapture(resolved) {
        const capture = {
            key: resolved.key,
            profile: resolved.profile || "compatible",
            sourceId: resolved.sourceId,
            connectionRevision: resolved.connectionRevision,
            sourceType: resolved.source.type,
            itemId: String(resolved.channel.item_id),
            mediaUrl: resolved.mediaUrl,
            generationId: null,
            directory: null,
            playlistPath: null,
            state: 'warming_up',
            startedAt: now(),
            viewers: new Map(),
            child: null,
            monitorTimer: null,
            quotaTimer: null,
            restartTimer: null,
            idleTimer: null,
            reconnectAttempt: 0,
            processEnded: false,
            stopping: false,
            errorCode: null,
            bufferStartMs: null,
            liveEdgeMs: null,
            segmentCount: 0,
            bufferDurationMs: 0,
            discontinuityCount: 0
        };
        const captureRoot = path.join(rootDirectory, capture.key);
        try {
            await fs.mkdir(captureRoot, { recursive: true });
            const currentSource = await getSource(resolved.sourceId);
            const sourceStillMatches = currentSource
                && currentSource.enabled
                && currentSource.type === resolved.source.type
                && sourceConnectionRevision(currentSource) === resolved.connectionRevision
                && !(currentSource.contentVisibility && currentSource.contentVisibility.live === false);
            if (!sourceStillMatches) {
                const error = new Error('Source changed while the timeshift capture was being prepared');
                error.statusCode = 409;
                throw error;
            }
            captures.set(capture.key, capture);
            save(capture);
            await startProcess(capture);
            return capture;
        } catch (error) {
            if (captures.get(capture.key) === capture) captures.delete(capture.key);
            if (capture.profile === NATIVE_PROFILE) {
                if (capture.generationId) await removeOwnedNativeGeneration(path.join(captureRoot,capture.generationId),NATIVE_FORMAT).catch(() => {});
            } else await fs.rm(captureRoot, { recursive: true, force: true }).catch(() => {});
            throw error;
        }
    }

    async function attachChannel({ sourceId, itemId, viewerId, sessionId, authEpoch, profile = "compatible" } = {}) {
        if (!["compatible", NATIVE_PROFILE].includes(profile)) {
            const error = new Error('Invalid timeshift capture profile');
            error.statusCode = 400;
            throw error;
        }
        if (shuttingDown) {
            const error = new Error('Timeshift service is shutting down');
            error.statusCode = 503;
            throw error;
        }
        if (viewerId === undefined || viewerId === null || String(viewerId).length > 128) {
            const error = new Error('Authenticated viewer required');
            error.statusCode = 401;
            throw error;
        }
        const resolved = await resolveChannel(sourceId, itemId);
        if(mediaGuard.blocksOrdinaryMedia())throw Object.assign(new Error('Exclusive playback owns the provider connection'),{statusCode:503});
        resolved.profile = profile;
        const viewerKey = String(viewerId);
        const viewerLeaseId = crypto.randomUUID();
        let capture = captures.get(resolved.key);
        if (pending.has(resolved.key)) {
            capture = await pending.get(resolved.key);
        } else if (!capture || capture.stopping || (capture.state === 'failed' && capture.viewers.size === 0)) {
            if (capture && captures.get(capture.key) === capture) await stopCapture(capture, 'idle');
            if (!pending.has(resolved.key) && captures.size + pending.size >= config.maxActiveCaptures) {
                const error = new Error('Too many timeshift captures are already running');
                error.statusCode = 429;
                throw error;
            }
            let promise = pending.get(resolved.key);
            if (!promise) {
                promise = (async () => {
                    try { await requireTemporaryStorage(); }
                    catch (error) {
                        // Before recovery, allocation or spawning: this request
                        // cannot have opened upstream. Do not claim this if a
                        // different capture for the same source is active.
                        if (![...captures.values()].some(c => c.sourceId === resolved.sourceId) &&
                            ![...pendingSources].some(([key, id]) => key !== resolved.key && id === resolved.sourceId)) {
                            error.dvrCaptureNotStarted = true;
                        }
                        throw error;
                    }
                    if (shuttingDown) {
                        const error = new Error('Timeshift service is shutting down');
                        error.statusCode = 503;
                        throw error;
                    }
                    return await recoverCapture(resolved) || await createCapture(resolved);
                })().finally(() => {
                    pending.delete(resolved.key);
                    pendingSources.delete(resolved.key);
                });
                pending.set(resolved.key, promise);
                pendingSources.set(resolved.key, resolved.sourceId);
            }
            capture = await promise;
        }
        if (shuttingDown || capture.stopping || captures.get(capture.key) !== capture) {
            const error = new Error('Timeshift capture is no longer available');
            error.statusCode = 503;
            throw error;
        }
        if ((capture.profile || "compatible") !== profile) {
            const error = new Error('A different capture profile is already using this channel');
            error.statusCode = 409;
            throw error;
        }
        if(mediaGuard.blocksOrdinaryMedia())throw Object.assign(new Error('Exclusive playback owns the provider connection'),{statusCode:503});
        capture.viewers.set(viewerLeaseId, { viewerId: viewerKey, lastSeenAt: now(),
            sessionBinding:dvrViewerBinding(sessionId,authEpoch) });
        expireViewers(capture);
        if (!capture.viewerTimer) {
            capture.viewerTimer = scheduleInterval(() => expireViewers(capture), VIEWER_SWEEP_INTERVAL_MS);
            capture.viewerTimer.unref?.();
        }
        if (capture.idleTimer) {
            cancel(capture.idleTimer);
            capture.idleTimer = null;
        }
        return { ...statusOf(capture), viewerLeaseId };
    }

    function scheduleIdleStop(capture) {
        if (capture.viewers.size !== 0 || capture.idleTimer || capture.stopping || shuttingDown
            || captures.get(capture.key) !== capture) return;
        capture.idleTimer = schedule(() => {
            capture.idleTimer = null;
            if (capture.viewers.size === 0) stopCapture(capture, 'idle').catch(() => {});
        }, config.idleStopMs);
        capture.idleTimer.unref?.();
    }

    function expireViewers(capture) {
        if (capture.stopping || captures.get(capture.key) !== capture) return;
        const cutoff = now() - config.viewerLeaseMs;
        for (const [leaseId, lease] of capture.viewers) {
            if (lease.lastSeenAt <= cutoff) capture.viewers.delete(leaseId);
        }
        scheduleIdleStop(capture);
    }

    function requireViewer(captureId, viewerId, viewerLeaseId) {
        const capture = captures.get(String(captureId));
        if (capture && !capture.stopping) expireViewers(capture);
        const lease = capture?.viewers.get(String(viewerLeaseId));
        if (!capture || capture.stopping || !lease || lease.viewerId !== String(viewerId)) {
            const error = new Error('Timeshift capture not found');
            error.statusCode = 404;
            throw error;
        }
        // Playlist, segment and status requests all count as activity. A
        // paused browser renews via status; a crashed client eventually expires.
        lease.lastSeenAt = now();
        return capture;
    }

    async function detachViewer({ captureId, viewerId, viewerLeaseId, releaseImmediately = false } = {}) {
        const existing = captures.get(String(captureId));
        const retry = releaseImmediately === true && existing?.handoffLease?.id === String(viewerLeaseId)
            && existing.handoffLease.viewerId === String(viewerId);
        const capture = retry ? existing : requireViewer(captureId, viewerId, viewerLeaseId);
        capture.viewers.delete(String(viewerLeaseId));
        if (releaseImmediately === true && capture.viewers.size === 0) {
            // Bind retries to the same authenticated, detached viewer. A
            // failed process stop must not be reported as a released input.
            capture.handoffLease = {id: String(viewerLeaseId), viewerId: String(viewerId)};
            await stopCapture(capture, 'handoff');
            return {...statusOf(capture), upstreamReleased: true};
        }
        scheduleIdleStop(capture);
        return releaseImmediately === true
            ? {...statusOf(capture), upstreamReleased: false}
            : statusOf(capture);
    }

    async function removeCaptureStorage(capture) {
        if (capture.profile === NATIVE_PROFILE) {
            if (capture.directory) await removeOwnedNativeGeneration(capture.directory,NATIVE_FORMAT);
        } else await fs.rm(path.join(rootDirectory, capture.key), { recursive: true, force: true });
        deleteCaptureRecord(capture.key);
    }

    async function stopCapture(capture, reason) {
        if (capture.stopPromise) return capture.stopPromise;
        capture.stopping = true;
        const operation = (async () => {
        if (capture.idleTimer) cancel(capture.idleTimer);
        if (capture.restartTimer) cancel(capture.restartTimer);
        if (capture.monitorTimer) cancelInterval(capture.monitorTimer);
        if (capture.quotaTimer) cancelInterval(capture.quotaTimer);
        if (capture.viewerTimer && (reason !== 'storage_limit' || capture.viewers.size === 0)) {
            cancelInterval(capture.viewerTimer);
            capture.viewerTimer = null;
        }
        capture.idleTimer = null;
        capture.restartTimer = null;
        capture.monitorTimer = null;
        capture.quotaTimer = null;
        const child = capture.child;
        if (reason === 'handoff' || capture.handoffLease || capture.profile === NATIVE_PROFILE) {
            // Retain the child on timeout so a subsequent stop cannot mistake
            // an unconfirmed input for a released connection.
            await confirmChildRelease(child, {schedule, cancel});
            capture.child = null;
        } else {
        capture.child = null;
        if (child && child.exitCode === null) {
            await new Promise(resolve => {
                let settled = false;
                let forceTimer;
                const finish = () => {
                    if (settled) return;
                    settled = true;
                    if (forceTimer) cancel(forceTimer);
                    resolve();
                };
                child.once('close', finish);
                child.kill('SIGTERM');
                if (settled) return;
                forceTimer = schedule(() => {
                    if (child.exitCode === null) child.kill('SIGKILL');
                    finish();
                }, 3000);
                forceTimer.unref && forceTimer.unref();
            });
        }
        }
        if (capture.refreshPromise) await capture.refreshPromise.catch(() => {});
        capture.state = reason === 'shutdown' ? 'interrupted' : reason === 'storage_limit' ? 'failed' : 'stopped';
        capture.errorCode = reason === 'storage_limit' ? 'STORAGE_LIMIT_EXCEEDED' : null;
        save(capture);
        if (reason === 'storage_limit') {
            if (capture.viewers.size === 0) {
                await removeCaptureStorage(capture);
                if (captures.get(capture.key) === capture) captures.delete(capture.key);
                return;
            }
            capture.stopping = false;
            return;
        }
        if (reason === 'idle' || reason === 'handoff') await removeCaptureStorage(capture);
        if (captures.get(capture.key) === capture) captures.delete(capture.key);
        })();
        capture.stopPromise = operation;
        try {
            return await operation;
        } finally {
            if (capture.stopPromise === operation) capture.stopPromise = null;
        }
    }

    // Only the authenticated admission coordinator may request this plan.
    // The route supplies the verified session identity on normal attachment.
    function prepareBurstSyncHandoff({owner,sessionId,authEpoch,pair,acquireWriter}={}){
        return prepareDvrHandoff({owner,sessionId,authEpoch,pair,captures,pending,
            getTokens:mediaToolLeaseTokens,sourceRevision:sourceConnectionRevision,
            acquireWriter,stopCapture,guard:mediaGuard,now,
            viewerLeaseMs:config.viewerLeaseMs,isClosing:()=>shuttingDown});
    }

    // Internal recording scheduler lookup only. Never attach or allocate a
    // capture here: an absent or foreign viewer must not open another input.
    async function getExistingRecordingLease({sourceId,itemId,viewerId} = {}) {
        if(shuttingDown||viewerId==null)return null;
        const resolved=await resolveChannel(sourceId,itemId);
        const capture=captures.get(resolved.key);
        if(!capture||capture.stopping||capture.state!=='live')return null;
        expireViewers(capture);
        const entry=[...capture.viewers.entries()].find(([,lease])=>lease.viewerId===String(viewerId));
        if(!entry)return null;
        return {captureId:capture.key,viewerLeaseId:entry[0],viewerId};
    }

    async function getStatus({ captureId, viewerId, viewerLeaseId } = {}) {
        const capture = requireViewer(captureId, viewerId, viewerLeaseId);
        await refreshPlaylist(capture);
        return { ...statusOf(capture), disk: await getStorageStatus() };
    }

    async function nativeInitReady(capture) {
        if (!capture.directory) return false;
        const stat = await fs.lstat(path.join(capture.directory, INIT_FILENAME)).catch(() => null);
        return !!(stat?.isFile() && stat.nlink === 1 && stat.size > 0);
    }

    async function getPlaylist({ captureId, viewerId, viewerLeaseId } = {}) {
        const capture = requireViewer(captureId, viewerId, viewerLeaseId);
        if (!capture.playlistPath) return null;
        try {
            const native = capture.profile === NATIVE_PROFILE;
            if (native && !await nativeInitReady(capture)) return null;
            return trimPlaylist(await fs.readFile(capture.playlistPath, 'utf8'), config.windowSeconds, native);
        } catch {
            return null;
        }
    }

    async function getSegmentPath({ captureId, viewerId, viewerLeaseId, segmentName } = {}) {
        const capture = requireViewer(captureId, viewerId, viewerLeaseId);
        const native = capture.profile === NATIVE_PROFILE;
        if (!capture.directory || typeof segmentName !== 'string' || !(native ? NATIVE_SEGMENT.test(segmentName) || segmentName === INIT_FILENAME : SEGMENT_NAME_PATTERN.test(segmentName))) return null;
        const directory = path.resolve(capture.directory);
        const file = path.resolve(directory, segmentName);
        if (!file.startsWith(directory + path.sep)) return null;
        try {
            const stat = await fs.lstat(file);
            return stat.isFile() && stat.nlink === 1 ? file : null;
        } catch {
            return null;
        }
    }

    async function stopSource(sourceId) {
        const normalizedSourceId = Number(sourceId);
        const pendingForSource = Array.from(pending.entries())
            .filter(([key]) => pendingSources.get(key) === normalizedSourceId)
            .map(([, promise]) => promise);
        await Promise.allSettled(pendingForSource);
        const matching = Array.from(captures.values()).filter(capture => capture.sourceId === normalizedSourceId);
        await Promise.all(matching.map(capture => stopCapture(capture, 'source_changed')));

        const db = getDb();
        const staleRows = db.prepare('SELECT capture_key FROM timeshift_captures WHERE source_id = ?').all(normalizedSourceId);
        await Promise.all(staleRows.map(row => /^[a-f0-9]{64}$/.test(row.capture_key)
            ? fs.rm(path.join(rootDirectory, row.capture_key), { recursive: true, force: true })
            : Promise.resolve()));
        db.prepare('DELETE FROM timeshift_segments WHERE capture_key IN (SELECT capture_key FROM timeshift_captures WHERE source_id = ?)').run(normalizedSourceId);
        db.prepare('DELETE FROM timeshift_captures WHERE source_id = ?').run(normalizedSourceId);
        return matching.length;
    }

    async function shutdown() {
        shuttingDown = true;
        if (maintenanceTimer) cancelInterval(maintenanceTimer);
        maintenanceTimer = null;
        if (sweepPending) await sweepPending.catch(() => {});
        await Promise.allSettled(Array.from(pending.values()));
        await Promise.all(Array.from(captures.values()).map(capture => stopCapture(capture, 'shutdown')));
    }

    return { resolveChannel, attachChannel, detachViewer, prepareBurstSyncHandoff, getExistingRecordingLease, getStatus, getStorageStatus, checkTemporaryStorage, startStorageMaintenance, getPlaylist, getSegmentPath, stopSource, shutdown, _captures: captures };
}

const instance = createTimeshiftService();

module.exports = {
    DEFAULT_WINDOW_MINUTES,
    MAX_WINDOW_MINUTES,
    DEFAULT_VIEWER_LEASE_MS,
    DEFAULT_MAX_ACTIVE_CAPTURES,
    DEFAULT_MAX_CAPTURE_BYTES,
    SEGMENT_SECONDS,
    CAPTURE_FORMAT,
    CAPTURE_FORMAT_FILE,
    buildFfmpegArgs,
    createTimeshiftService,
    getTimeshiftConfig,
    parsePlaylistSegments,
    parsePlaylistWindow,
    ...instance
};



