'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
    buildFfmpegArgs,
    CAPTURE_FORMAT,
    CAPTURE_FORMAT_FILE,
    createTimeshiftService,
    getTimeshiftConfig,
    parsePlaylistWindow
} = require('../server/services/timeshiftService');

class FakeChild extends EventEmitter {
    constructor() {
        super();
        this.stderr = new EventEmitter();
        this.exitCode = null;
        this.killed = false;
    }

    kill() {
        this.killed = true;
        this.exitCode = 0;
        this.emit('close', 0);
        return true;
    }
}

async function main() {
    const config = getTimeshiftConfig({
        NODECAST_TIMESHIFT_WINDOW_MINUTES: '180',
        NODECAST_TIMESHIFT_IDLE_STOP_MS: '1500'
    });
    assert.equal(config.windowMinutes, 120, 'The configured rolling window must never exceed 120 minutes.');
    assert.equal(config.windowSeconds, 7200);
    assert.equal(config.idleStopMs, 1500);
    assert.equal(config.viewerLeaseMs, 180_000);
    assert.equal(getTimeshiftConfig({ NODECAST_TIMESHIFT_VIEWER_LEASE_MS: '9999999' }).viewerLeaseMs, 900_000);
    assert.equal(config.maxActiveCaptures, 4);
    assert.equal(config.maxCaptureBytes, 20 * 1024 * 1024 * 1024);
    assert.equal(config.maxTotalCacheBytes, 20 * 1024 * 1024 * 1024);
    assert.equal(getTimeshiftConfig({ NODECAST_TIMESHIFT_MAX_TOTAL_BYTES: '1024' }).maxTotalCacheBytes, 1024);

    const args = buildFfmpegArgs({
        url: 'https://provider.example/live/user/pass/99.m3u8',
        directory: '/tmp/nodecast-timeshift',
        windowSeconds: 7200
    });
    assert.equal(args[args.indexOf('-hls_list_size') + 1], '1800');
    assert.equal(args[args.indexOf('-c:v') + 1], 'libx264');
    assert.equal(args[args.indexOf('-c:a') + 1], 'aac');
    assert.equal(args[args.indexOf('-pix_fmt') + 1], 'yuv420p');
    assert.equal(args[args.indexOf('-force_key_frames') + 1], 'expr:gte(t,n_forced*4)');
    assert.ok(args.includes('-protocol_whitelist'), 'FFmpeg inputs must use the media network checkpoint protocol policy.');
    assert.ok(args.includes('append_list+delete_segments+omit_endlist+program_date_time+temp_file'), 'Reconnects must append to the existing rolling playlist.');
    assert.equal(args[args.length - 1], path.join('/tmp/nodecast-timeshift', 'index.m3u8'));

    const startedAt = Date.now() - 4000;
    const playlist = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-PROGRAM-DATE-TIME:' + new Date(startedAt).toISOString(),
        '#EXTINF:4.000,',
        'seg1234567890.ts',
        ''
    ].join('\n');
    const parsed = parsePlaylistWindow(playlist);
    assert.equal(parsed.segmentCount, 1);
    assert.equal(parsed.bufferDurationMs, 4000);
    assert.equal(parsed.bufferStartMs, startedAt);
    assert.equal(parsed.liveEdgeMs, startedAt + 4000);
    assert.equal(
        parsePlaylistWindow(playlist.replace('seg1234567890.ts', '/var/tmp/capture/seg1234567890.ts')).segmentCount,
        1,
        'Absolute FFmpeg segment paths must normalize to safe local segment names.'
    );

    const rootDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-timeshift-test-'));
    const persisted = [];
    const children = [];
    let spawnCount = 0;
    const service = createTimeshiftService({
        loadCaptureRecord: () => null,
        getSource: async () => ({
            id: 44,
            type: 'm3u',
            enabled: true,
            connectionRevision: 2,
            contentVisibility: { live: true }
        }),
        getChannel: async (_sourceId, itemId) => ({
            item_id: itemId,
            stream_url: 'https://provider.example/live/' + itemId + '.m3u8'
        }),
        authorizeUrl: async value => value,
        ffmpegPath: '/fake/ffmpeg',
        rootDirectory,
        config: { windowSeconds: 7200, idleStopMs: 60_000 },
        persist: record => persisted.push(record),
        deleteCaptureRecord: () => {},
        persistSegments: () => {},
        clearSegmentIndex: () => {},
        spawnTool: (_command, spawnArgs) => {
            spawnCount += 1;
            const child = new FakeChild();
            children.push(child);
            const playlistPath = spawnArgs[spawnArgs.length - 1];
            const segmentName = 'seg1234567890.ts';
            fs.writeFileSync(path.join(path.dirname(playlistPath), segmentName), 'fake-segment');
            fs.writeFileSync(playlistPath, playlist.replace('seg1234567890.ts', segmentName));
            return child;
        }
    });

    try {
        const [viewerOne, viewerTwo] = await Promise.all([
            service.attachChannel({ sourceId: 44, itemId: 'channel-a', viewerId: 1 }),
            service.attachChannel({ sourceId: 44, itemId: 'channel-a', viewerId: 2 })
        ]);
        assert.equal(viewerOne.captureId, viewerTwo.captureId, 'Viewers of one channel must share the capture identity.');
        assert.equal(viewerTwo.viewerCount, 2);
        assert.equal(spawnCount, 1, 'Concurrent viewers must share one FFmpeg process.');

        const currentStatus = await service.getStatus({ captureId: viewerOne.captureId, viewerId: 2, viewerLeaseId: viewerTwo.viewerLeaseId });
        assert.equal(currentStatus.segmentCount, 1);
        assert.equal(currentStatus.bufferDurationMs, 4000);
        assert.ok(currentStatus.disk && currentStatus.disk.availablePercent >= 0 && currentStatus.disk.availablePercent <= 100);
        const currentPlaylist = await service.getPlaylist({ captureId: viewerOne.captureId, viewerId: 1, viewerLeaseId: viewerOne.viewerLeaseId });
        assert.ok(currentPlaylist.includes('seg1234567890.ts'));
        // Scheduled recording lookup reuses an already-authorized viewer.
        assert.deepEqual(await service.getExistingRecordingLease({sourceId:44,itemId:'channel-a',viewerId:1}),
            {captureId:viewerOne.captureId,viewerLeaseId:viewerOne.viewerLeaseId,viewerId:1});
        assert.equal(await service.getExistingRecordingLease({sourceId:44,itemId:'channel-a',viewerId:999}),null);
        assert.equal(await service.getExistingRecordingLease({sourceId:44,itemId:'channel-b',viewerId:1}),null);
        assert.equal(spawnCount,1,'Recording lookup must never start an upstream input');


        const segmentPath = await service.getSegmentPath({
            captureId: viewerOne.captureId,
            viewerId: 2,
            viewerLeaseId: viewerTwo.viewerLeaseId,
            segmentName: 'seg1234567890.ts'
        });
        assert.ok(segmentPath && fs.existsSync(segmentPath));
        assert.equal(await service.getSegmentPath({
            captureId: viewerOne.captureId,
            viewerId: 2,
            viewerLeaseId: viewerTwo.viewerLeaseId,
            segmentName: '../secret.ts'
        }), null);

        const afterDetach = await service.detachViewer({ captureId: viewerOne.captureId, viewerId: 1, viewerLeaseId: viewerOne.viewerLeaseId, releaseImmediately:true });
        assert.equal(afterDetach.viewerCount, 1, 'Detaching one viewer must not stop the shared capture.');
        assert.equal(afterDetach.upstreamReleased, false);
        assert.equal(await service.getExistingRecordingLease({sourceId:44,itemId:'channel-a',viewerId:1}),null);
        assert.equal(spawnCount,1);

        assert.equal(children[0].killed, false);
        await assert.rejects(
            service.getStatus({ captureId: viewerOne.captureId, viewerId: 1, viewerLeaseId: viewerOne.viewerLeaseId }),
            /not found/
        );

        assert.ok(persisted.some(record => record.state === 'warming_up'));
        // Last authenticated viewer receives confirmation only after child exit.
        await assert.rejects(service.detachViewer({captureId:viewerTwo.captureId,viewerId:1,
            viewerLeaseId:viewerTwo.viewerLeaseId,releaseImmediately:true}), /not found/);
        const child = children[0];
        child.kill = () => { child.killed = true; return true; };
        let confirmed = false;
        const handoff = service.detachViewer({captureId:viewerTwo.captureId,viewerId:2,
            viewerLeaseId:viewerTwo.viewerLeaseId,releaseImmediately:true}).then(result => {
            confirmed = true; return result;
        });
        await Promise.resolve();
        assert.equal(child.killed,true);
        assert.equal(confirmed,false);
        assert.equal(spawnCount,1);
        child.exitCode = 0;
        child.emit('close',0);
        assert.equal((await handoff).upstreamReleased,true);
        assert.equal(service._captures.size,0);
        assert.equal(fs.existsSync(path.join(rootDirectory,viewerTwo.captureId)),false);
        await service.attachChannel({sourceId:44,itemId:'channel-b',viewerId:2});
        assert.equal(spawnCount,2);
        await Promise.all([service.shutdown(), service.shutdown()]);
        assert.equal(children[1].killed, true, 'Concurrent shutdown requests must both await the FFmpeg child stopping.');
    } finally {
        await service.shutdown();
        fs.rmSync(rootDirectory, { recursive: true, force: true });
    }

    // Opt-in HEVC capture shares the existing channel identity. A legacy
    // request for that channel cannot spawn a competing upstream recorder.
    const nativeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-timeshift-native-'));
    const nativePlaylist = [
        '#EXTM3U','#EXT-X-VERSION:7','#EXT-X-TARGETDURATION:4','#EXT-X-MEDIA-SEQUENCE:1',
        '#EXT-X-MAP:URI="init.mp4"','#EXTINF:4.000000,','seg1234567890.m4s',''
    ].join('\n');
    let nativeSpawns = 0;
    let nativeChild;
    const nativeService = createTimeshiftService({
        rootDirectory: nativeRoot,
        loadCaptureRecord: () => null,
        getSource: async () => ({id:44,type:'m3u',enabled:true,connectionRevision:2}),
        getChannel: async (_sourceId,itemId) => ({item_id:itemId,stream_url:'https://provider.example/live/'+itemId}),
        authorizeUrl: async value => value,
        ffmpegPath:'/fake/ffmpeg',
        persist:()=>{},
        persistSegments:()=>{},
        clearSegmentIndex:()=>{},
        deleteCaptureRecord:()=>{},
        spawnTool:(_command,args)=>{
            nativeSpawns++;
            assert.equal(args[args.indexOf('-c:v')+1],'copy');
            const directory = path.dirname(args.at(-1));
            fs.writeFileSync(path.join(directory,'index.m3u8'),nativePlaylist);
            fs.writeFileSync(path.join(directory,'init.mp4'),'init');
            fs.writeFileSync(path.join(directory,'seg1234567890.m4s'),'fragment');
            return nativeChild = new FakeChild();
        }
    });
    try {
        await assert.rejects(nativeService.attachChannel({sourceId:44,itemId:'native',viewerId:1,profile:'unknown'}),
            error=>error.statusCode===400);
        const lease = await nativeService.attachChannel({sourceId:44,itemId:'native',viewerId:1,profile:'hevc-fmp4'});
        assert.equal(lease.profile,'hevc-fmp4');
        const query = {captureId:lease.captureId,viewerId:1,viewerLeaseId:lease.viewerLeaseId};
        const nativeStatus = await nativeService.getStatus(query);
        assert.equal(nativeStatus.segmentCount,1);
        assert.equal(nativeStatus.state,'live');
        assert.ok((await nativeService.getPlaylist(query)).includes('init.mp4'));
        assert.ok(await nativeService.getSegmentPath({...query,segmentName:'init.mp4'}));
        assert.ok(await nativeService.getSegmentPath({...query,segmentName:'seg1234567890.m4s'}));
        assert.equal(await nativeService.getSegmentPath({...query,segmentName:'seg1234567890.ts'}),null);
        assert.equal(await nativeService.getSegmentPath({...query,segmentName:'../init.mp4'}),null);
        await assert.rejects(nativeService.getSegmentPath({...query,viewerId:2,segmentName:'init.mp4'}),/not found/);
        await assert.rejects(nativeService.attachChannel({sourceId:44,itemId:'native',viewerId:2}),
            error=>error.statusCode===409);
        assert.equal(nativeSpawns,1);
        nativeChild.exitCode=1;
        nativeChild.emit('close',1);
        assert.equal((await nativeService.getStatus(query)).state,'failed');
        assert.equal(nativeSpawns,1);
        assert.equal((await nativeService.detachViewer({...query,releaseImmediately:true})).upstreamReleased,true);
    } finally {
        await nativeService.shutdown();
        fs.rmSync(nativeRoot,{recursive:true,force:true});
    }

    // Cache admission must fail before starting an upstream connection.
    const quotaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-timeshift-admission-'));
    let quotaSpawns = 0;
    let quotaChecks = 0;
    const quotaService = createTimeshiftService({
        rootDirectory: quotaRoot,
        getSource: async () => ({id: 44, type: 'm3u', enabled: true, connectionRevision: 2}),
        getChannel: async (_sourceId,itemId) => ({item_id: itemId, stream_url: 'https://provider.example/live/' + itemId}),
        authorizeUrl: async value => value,
        sweepCache: async ({isProtected}) => {
            quotaChecks++;
            assert.ok(typeof isProtected === 'function');
            if (quotaChecks === 1) return {canWrite: false};
            throw Error('storage probe failed');
        },
        loadCaptureRecord: () => null,
        ffmpegPath: '/fake/ffmpeg',
        spawnTool: () => { quotaSpawns++; return new FakeChild(); }
    });
    try {
        await assert.rejects(quotaService.attachChannel({sourceId:44,itemId:'quota',viewerId:1}),
            error => error.statusCode === 507);
        await assert.rejects(quotaService.attachChannel({sourceId:44,itemId:'quota',viewerId:1}),
            error => error.statusCode === 503);
        assert.equal(quotaSpawns, 0);
        assert.equal(quotaService._captures.size, 0);
    } finally {
        await quotaService.shutdown();
        fs.rmSync(quotaRoot,{recursive:true,force:true});
    }

    // A failed browser teardown must not leave permanent recording leases.
    const expiryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-timeshift-expiry-'));
    let clock = 1000;
    const intervals = [];
    const timeouts = [];
    const expiredChildren = [];
    const deletedKeys = [];
    const expiryService = createTimeshiftService({
        loadCaptureRecord: () => null,
        getSource: async () => ({ id: 44, type: 'm3u', enabled: true, connectionRevision: 1 }),
        getChannel: async (_sourceId, itemId) => ({ item_id: itemId, stream_url: 'https://provider.example/live/' + itemId }),
        authorizeUrl: async value => value,
        ffmpegPath: '/fake/ffmpeg',
        rootDirectory: expiryRoot,
        config: { viewerLeaseMs: 2000, idleStopMs: 1000 },
        now: () => clock,
        persist: () => {},
        persistSegments: () => {},
        clearSegmentIndex: () => {},
        deleteCaptureRecord: key => deletedKeys.push(key),
        setTimeout: (callback, ms) => {
            const timer = { callback, ms, canceled: false, unref() {} };
            timeouts.push(timer);
            return timer;
        },
        clearTimeout: timer => { timer.canceled = true; },
        setInterval: (callback, ms) => {
            const timer = { callback, ms, canceled: false, unref() {} };
            intervals.push(timer);
            return timer;
        },
        clearInterval: timer => { timer.canceled = true; },
        spawnTool: () => {
            const child = new FakeChild();
            expiredChildren.push(child);
            return child;
        }
    });
    try {
        const first = await expiryService.attachChannel({ sourceId: 44, itemId: 'expiry', viewerId: 1 });
        const second = await expiryService.attachChannel({ sourceId: 44, itemId: 'expiry', viewerId: 2 });
        const capture = expiryService._captures.get(first.captureId);
        const firstCredentials = { captureId: first.captureId, viewerId: 1, viewerLeaseId: first.viewerLeaseId };
        const secondCredentials = { captureId: second.captureId, viewerId: 2, viewerLeaseId: second.viewerLeaseId };
        const sweep = intervals.find(timer => timer.ms === 15000);
        assert.ok(sweep);
        clock = 2000;
        await expiryService.getStatus(firstCredentials);
        clock = 3000;
        sweep.callback();
        assert.equal(capture.viewers.size, 1);
        await assert.rejects(expiryService.getStatus(secondCredentials), /not found/);
        assert.equal(expiredChildren[0].killed, false);
        assert.equal(timeouts.length, 0, 'Do not stop a capture while another viewer is active.');
        clock = 3500;
        await assert.rejects(expiryService.getStatus({ ...firstCredentials, viewerId: 2 }), /not found/);
        clock = 4000;
        sweep.callback();
        assert.equal(capture.viewers.size, 0, 'A wrong viewer must not renew another viewer lease.');
        const idle = timeouts.find(timer => timer.ms === 1000);
        assert.ok(idle);
        idle.callback();
        await capture.stopPromise;
        assert.equal(expiredChildren[0].killed, true);
        assert.equal(expiryService._captures.size, 0);
        assert.equal(fs.existsSync(capture.directory), false);
        assert.deepEqual(deletedKeys, [first.captureId]);
        assert.equal(sweep.canceled, true);
    } finally {
        await expiryService.shutdown();
        fs.rmSync(expiryRoot, { recursive: true, force: true });
    }

    // Upstream reconnects must keep the same generation, directory, and pre-existing segments.
    const reconnectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-timeshift-reconnect-'));
    const reconnectTimers = [];
    const reconnectChildren = [];
    const reconnectArgs = [];
    let secondSpawn;
    const secondSpawnStarted = new Promise(resolve => { secondSpawn = resolve; });
    const reconnectService = createTimeshiftService({
        loadCaptureRecord: () => null,
        getSource: async () => ({
            id: 47,
            type: 'm3u',
            enabled: true,
            connectionRevision: 1,
            contentVisibility: { live: true }
        }),
        getChannel: async (_sourceId, itemId) => ({
            item_id: itemId,
            stream_url: 'https://provider.example/live/' + itemId + '.m3u8'
        }),
        authorizeUrl: async value => value,
        ffmpegPath: '/fake/ffmpeg',
        rootDirectory: reconnectRoot,
        persist: () => {},
        persistSegments: () => {},
        clearSegmentIndex: () => {},
        setTimeout: callback => {
            reconnectTimers.push(callback);
            return { unref() {} };
        },
        clearTimeout: () => {},
        spawnTool: (_command, spawnArgs) => {
            reconnectArgs.push(spawnArgs);
            const child = new FakeChild();
            reconnectChildren.push(child);
            if (reconnectChildren.length === 2) secondSpawn();
            return child;
        }
    });
    try {
        const lease = await reconnectService.attachChannel({ sourceId: 47, itemId: 'channel-reconnect', viewerId: 9 });
        const capture = reconnectService._captures.get(lease.captureId);
        const originalGeneration = capture.generationId;
        const originalDirectory = capture.directory;
        const preservedSegment = path.join(originalDirectory, 'seg1234567890.ts');
        fs.writeFileSync(preservedSegment, 'pre-reconnect-segment');
        fs.writeFileSync(capture.playlistPath, playlist);
        const credentials = { captureId: lease.captureId, viewerId: 9, viewerLeaseId: lease.viewerLeaseId };
        assert.equal((await reconnectService.getStatus(credentials)).state, 'live');
        reconnectChildren[0].emit('close', 1);
        assert.equal((await reconnectService.getStatus(credentials)).state, 'reconnecting',
            'A stale playable playlist does not mean the upstream has returned.');
        assert.equal(reconnectTimers.length, 1, 'An upstream interruption must schedule a reconnect.');
        reconnectTimers[0]();
        await secondSpawnStarted;
        assert.equal(capture.generationId, originalGeneration, 'Reconnect must retain the active recording generation.');
        assert.equal(capture.directory, originalDirectory, 'Reconnect must reuse the existing recording directory.');
        assert.equal(fs.readFileSync(preservedSegment, 'utf8'), 'pre-reconnect-segment', 'Reconnect must not erase segments captured before the interruption.');
        assert.ok(reconnectArgs[1].includes('append_list+delete_segments+omit_endlist+program_date_time+temp_file'), 'The resumed FFmpeg process must append to the rolling playlist.');
        assert.equal((await reconnectService.getStatus(credentials)).state, 'reconnecting',
            'Spawning a new child is not evidence of upstream recovery.');
        fs.writeFileSync(path.join(capture.directory, 'seg1234567891.ts'), 'new-segment');
        fs.writeFileSync(capture.playlistPath, playlist + '#EXTINF:4.0,\nseg1234567891.ts\n');
        assert.equal((await reconnectService.getStatus(credentials)).state, 'live',
            'A fresh segment must restore the live state.');
    } finally {
        await reconnectService.shutdown();
        fs.rmSync(reconnectRoot, { recursive: true, force: true });
    }

    // A fresh service instance must restore the persisted generation and playlist.
    const recoveryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-timeshift-recovery-'));
    const recoveryGeneration = '123e4567-e89b-12d3-a456-426614174000';
    let recoveredKey;
    let recoverySpawnArgs;
    const recoveryService = createTimeshiftService({
        loadCaptureRecord: captureKey => {
            recoveredKey = captureKey;
            const directory = path.join(recoveryRoot, captureKey, recoveryGeneration);
            fs.mkdirSync(directory, { recursive: true });
            fs.writeFileSync(path.join(directory, CAPTURE_FORMAT_FILE), CAPTURE_FORMAT);
            fs.writeFileSync(path.join(directory, 'index.m3u8'), playlist);
            fs.writeFileSync(path.join(directory, 'seg1234567890.ts'), 'persisted-before-restart');
            return {
                capture_key: captureKey,
                source_id: 48,
                connection_revision: 3,
                source_type: 'm3u',
                item_id: 'channel-restart',
                generation_id: recoveryGeneration,
                directory_name: captureKey,
                started_at: startedAt
            };
        },
        getSource: async () => ({
            id: 48,
            type: 'm3u',
            enabled: true,
            connectionRevision: 3,
            contentVisibility: { live: true }
        }),
        getChannel: async () => ({
            item_id: 'channel-restart',
            stream_url: 'https://provider.example/live/restart.m3u8'
        }),
        authorizeUrl: async value => value,
        ffmpegPath: '/fake/ffmpeg',
        rootDirectory: recoveryRoot,
        persist: () => {},
        persistSegments: () => {},
        clearSegmentIndex: () => {},
        spawnTool: (_command, args) => {
            recoverySpawnArgs = args;
            return new FakeChild();
        }
    });
    try {
        const restoredLease = await recoveryService.attachChannel({
            sourceId: 48,
            itemId: 'channel-restart',
            viewerId: 10
        });
        const restored = recoveryService._captures.get(restoredLease.captureId);
        assert.ok(recoveredKey, 'Recovery must look up the saved capture record.');
        assert.equal(restored.generationId, recoveryGeneration, 'Recovery must reuse the persisted generation.');
        assert.ok(restored.directory.endsWith(path.join(recoveredKey, recoveryGeneration)));
        assert.equal(restored.segmentCount, 1, 'Recovery must restore the existing playlist window.');
        assert.equal(fs.readFileSync(path.join(restored.directory, 'seg1234567890.ts'), 'utf8'), 'persisted-before-restart');
        assert.ok(recoverySpawnArgs.includes('append_list+delete_segments+omit_endlist+program_date_time+temp_file'));
    } finally {
        await recoveryService.shutdown();
        fs.rmSync(recoveryRoot, { recursive: true, force: true });
    }

    // A persisted playlist with a missing segment must not be exposed; start a clean generation.
    const damagedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-timeshift-damaged-'));
    const damagedGeneration = '123e4567-e89b-12d3-a456-426614174000';
    let damagedSpawnArgs;
    const damagedService = createTimeshiftService({
        loadCaptureRecord: captureKey => {
            const directory = path.join(damagedRoot, captureKey, damagedGeneration);
            fs.mkdirSync(directory, { recursive: true });
            fs.writeFileSync(path.join(directory, CAPTURE_FORMAT_FILE), CAPTURE_FORMAT);
            fs.writeFileSync(path.join(directory, 'index.m3u8'), playlist);
            return {
            capture_key: captureKey,
            source_id: 49,
            connection_revision: 1,
            source_type: 'm3u',
            item_id: 'channel-damaged',
            generation_id: damagedGeneration,
            directory_name: captureKey,
            started_at: startedAt
            };
        },
        getSource: async () => ({
            id: 49,
            type: 'm3u',
            enabled: true,
            connectionRevision: 1,
            contentVisibility: { live: true }
        }),
        getChannel: async () => ({
            item_id: 'channel-damaged',
            stream_url: 'https://provider.example/live/damaged.m3u8'
        }),
        authorizeUrl: async value => value,
        ffmpegPath: '/fake/ffmpeg',
        rootDirectory: damagedRoot,
        persist: () => {},
        persistSegments: () => {},
        clearSegmentIndex: () => {},
        spawnTool: (_command, args) => {
            damagedSpawnArgs = args;
            return new FakeChild();
        }
    });
    try {
        const damagedKey = (await damagedService.attachChannel({
            sourceId: 49,
            itemId: 'channel-damaged',
            viewerId: 11
        })).captureId;
        const replacement = damagedService._captures.get(damagedKey);
        assert.notEqual(replacement.generationId, damagedGeneration, 'A damaged saved playlist must start a new generation.');
        assert.equal(replacement.segmentCount, 0, 'Missing saved segments must not be advertised as seekable.');
        assert.ok(damagedSpawnArgs, 'A clean replacement capture must start after recovery is rejected.');
    } finally {
        await damagedService.shutdown();
        fs.rmSync(damagedRoot, { recursive: true, force: true });
    }

    // A complete stream-copy playlist from an older version must not be mixed
    // with the new H.264/AAC output.
    const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-timeshift-legacy-'));
    const legacyService = createTimeshiftService({
        loadCaptureRecord: captureKey => {
            const directory = path.join(legacyRoot, captureKey, recoveryGeneration);
            fs.mkdirSync(directory, { recursive: true });
            fs.writeFileSync(path.join(directory, 'index.m3u8'), playlist);
            fs.writeFileSync(path.join(directory, 'seg1234567890.ts'), 'legacy-stream-copy');
            return {
                capture_key: captureKey, source_id: 53, connection_revision: 1,
                source_type: 'm3u', item_id: 'legacy', generation_id: recoveryGeneration,
                directory_name: captureKey, started_at: startedAt
            };
        },
        getSource: async () => ({ id: 53, type: 'm3u', enabled: true, connectionRevision: 1 }),
        getChannel: async () => ({ item_id: 'legacy', stream_url: 'https://provider.example/live/legacy.m3u8' }),
        authorizeUrl: async value => value,
        ffmpegPath: '/fake/ffmpeg',
        rootDirectory: legacyRoot,
        persist: () => {}, persistSegments: () => {}, clearSegmentIndex: () => {},
        spawnTool: () => new FakeChild()
    });
    try {
        const lease = await legacyService.attachChannel({ sourceId: 53, itemId: 'legacy', viewerId: 15 });
        const replacement = legacyService._captures.get(lease.captureId);
        assert.notEqual(replacement.generationId, recoveryGeneration);
        assert.equal(replacement.segmentCount, 0);
        assert.equal(fs.readFileSync(path.join(replacement.directory, CAPTURE_FORMAT_FILE), 'utf8'), CAPTURE_FORMAT);
        assert.equal(fs.existsSync(path.join(legacyRoot, lease.captureId, recoveryGeneration)), false);
    } finally {
        await legacyService.shutdown();
        fs.rmSync(legacyRoot, { recursive: true, force: true });
    }

    // If the source revision changes during recovery, the stale recording must not start.
    const changedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-timeshift-changed-'));
    let changedSourceReads = 0;
    let changedSpawnCount = 0;
    const changedService = createTimeshiftService({
        loadCaptureRecord: captureKey => ({
            capture_key: captureKey,
            source_id: 50,
            connection_revision: 1,
            source_type: 'm3u',
            item_id: 'channel-changed',
            generation_id: recoveryGeneration,
            directory_name: captureKey,
            started_at: startedAt
        }),
        getSource: async () => ({
            id: 50,
            type: 'm3u',
            enabled: true,
            connectionRevision: ++changedSourceReads === 1 ? 1 : 2,
            contentVisibility: { live: true }
        }),
        getChannel: async () => ({
            item_id: 'channel-changed',
            stream_url: 'https://provider.example/live/changed.m3u8'
        }),
        authorizeUrl: async value => value,
        ffmpegPath: '/fake/ffmpeg',
        rootDirectory: changedRoot,
        persist: () => {},
        persistSegments: () => {},
        clearSegmentIndex: () => {},
        spawnTool: () => {
            changedSpawnCount += 1;
            return new FakeChild();
        }
    });
    try {
        await assert.rejects(
            changedService.attachChannel({ sourceId: 50, itemId: 'channel-changed', viewerId: 12 }),
            /Source changed/
        );
        assert.equal(changedSpawnCount, 0, 'A persisted recording from an old source revision must never start FFmpeg.');
    } finally {
        await changedService.shutdown();
        fs.rmSync(changedRoot, { recursive: true, force: true });
    }

    // The source is checked again immediately before FFmpeg is spawned.
    const launchValidationRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-timeshift-launch-validation-'));
    let launchSourceReads = 0;
    let launchSpawnCount = 0;
    const launchValidationService = createTimeshiftService({
        loadCaptureRecord: () => null,
        getSource: async () => ({
            id: 51,
            type: 'm3u',
            enabled: true,
            connectionRevision: ++launchSourceReads < 3 ? 1 : 2,
            contentVisibility: { live: true }
        }),
        getChannel: async (_sourceId, itemId) => ({
            item_id: itemId,
            stream_url: 'https://provider.example/live/' + itemId + '.m3u8'
        }),
        authorizeUrl: async value => value,
        ffmpegPath: '/fake/ffmpeg',
        rootDirectory: launchValidationRoot,
        persist: () => {},
        persistSegments: () => {},
        clearSegmentIndex: () => {},
        spawnTool: () => {
            launchSpawnCount += 1;
            return new FakeChild();
        }
    });
    try {
        await assert.rejects(
            launchValidationService.attachChannel({ sourceId: 51, itemId: 'channel-launch-stale', viewerId: 13 }),
            /Source changed/
        );
        assert.equal(launchSourceReads, 3, 'The source must be re-read immediately before FFmpeg launch.');
        assert.equal(launchSpawnCount, 0, 'FFmpeg must not launch if the source changes during capture setup.');
    } finally {
        await launchValidationService.shutdown();
        fs.rmSync(launchValidationRoot, { recursive: true, force: true });
    }

    // A source revision change between recovery validation and FFmpeg launch must clean up the restored capture.
    const recoveryRaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-timeshift-recovery-race-'));
    let recoveryRaceReads = 0;
    let recoveryRaceSpawns = 0;
    const recoveryRaceService = createTimeshiftService({
        loadCaptureRecord: captureKey => {
            const directory = path.join(recoveryRaceRoot, captureKey, recoveryGeneration);
            fs.mkdirSync(directory, { recursive: true });
            fs.writeFileSync(path.join(directory, CAPTURE_FORMAT_FILE), CAPTURE_FORMAT);
            fs.writeFileSync(path.join(directory, 'index.m3u8'), playlist);
            fs.writeFileSync(path.join(directory, 'seg1234567890.ts'), 'persisted-before-race');
            return {
                capture_key: captureKey,
                source_id: 52,
                connection_revision: 1,
                source_type: 'm3u',
                item_id: 'channel-recovery-race',
                generation_id: recoveryGeneration,
                directory_name: captureKey,
                started_at: startedAt
            };
        },
        getSource: async () => ({
            id: 52,
            type: 'm3u',
            enabled: true,
            connectionRevision: ++recoveryRaceReads < 3 ? 1 : 2,
            contentVisibility: { live: true }
        }),
        getChannel: async () => ({
            item_id: 'channel-recovery-race',
            stream_url: 'https://provider.example/live/recovery-race.m3u8'
        }),
        authorizeUrl: async value => value,
        ffmpegPath: '/fake/ffmpeg',
        rootDirectory: recoveryRaceRoot,
        persist: () => {},
        persistSegments: () => {},
        clearSegmentIndex: () => {},
        spawnTool: () => {
            recoveryRaceSpawns += 1;
            return new FakeChild();
        }
    });
    try {
        await assert.rejects(
            recoveryRaceService.attachChannel({ sourceId: 52, itemId: 'channel-recovery-race', viewerId: 14 }),
            /Source changed/
        );
        assert.equal(recoveryRaceSpawns, 0, 'A source change before recovered FFmpeg launch must prevent spawning.');
        assert.equal(recoveryRaceService._captures.size, 0, 'A failed recovery must not leave a stale capture in memory.');
    } finally {
        await recoveryRaceService.shutdown();
        fs.rmSync(recoveryRaceRoot, { recursive: true, force: true });
    }

    // A reconnect can be in asynchronous directory creation when shutdown starts.
    // It must re-check lifecycle state before spawning a second FFmpeg process.
    const raceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-timeshift-race-'));
    let mkdirCalls = 0;
    let releaseDelayedMkdir;
    let signalDelayedMkdir;
    const delayedMkdirStarted = new Promise(resolve => { signalDelayedMkdir = resolve; });
    let delayedMkdirPromise;
    const restartCallbacks = [];
    let raceSpawnCount = 0;
    const raceService = createTimeshiftService({
        loadCaptureRecord: () => null,
        getSource: async () => ({
            id: 45,
            type: 'm3u',
            enabled: true,
            connectionRevision: 1,
            contentVisibility: { live: true }
        }),
        getChannel: async (_sourceId, itemId) => ({
            item_id: itemId,
            stream_url: 'https://provider.example/live/' + itemId + '.m3u8'
        }),
        authorizeUrl: async value => value,
        ffmpegPath: '/fake/ffmpeg',
        rootDirectory: raceRoot,
        config: { windowSeconds: 7200 },
        persist: () => {},
        persistSegments: () => {},
        clearSegmentIndex: () => {},
        setTimeout: callback => {
            restartCallbacks.push(callback);
            return { unref() {} };
        },
        clearTimeout: () => {},
        fileSystem: {
            rm: fs.promises.rm.bind(fs.promises),
            mkdir: async (...args) => {
                mkdirCalls += 1;
                if (mkdirCalls === 2) {
                    delayedMkdirPromise = new Promise(resolve => { releaseDelayedMkdir = resolve; });
                    signalDelayedMkdir();
                    await delayedMkdirPromise;
                }
                return fs.promises.mkdir(...args);
            }
        },
        spawnTool: () => {
            raceSpawnCount += 1;
            return new FakeChild();
        }
    });
    try {
        await raceService.attachChannel({ sourceId: 45, itemId: 'channel-race', viewerId: 7 });
        const raceCapture = Array.from(raceService._captures.values())[0];
        raceCapture.child.emit('close', 1);
        assert.equal(restartCallbacks.length, 1, 'An ended provider process must schedule a reconnect.');
        restartCallbacks[0]();
        await delayedMkdirStarted;
        await raceService.shutdown();
        releaseDelayedMkdir();
        await delayedMkdirPromise;
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.equal(raceSpawnCount, 1, 'Shutdown during reconnect directory creation must prevent a second FFmpeg spawn.');
    } finally {
        releaseDelayedMkdir?.();
        await raceService.shutdown();
        fs.rmSync(raceRoot, { recursive: true, force: true });
    }

    // A source can change while its initial capture directory is being created.
    // Revalidate the source revision before registering or spawning the capture.
    const staleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-timeshift-stale-'));
    let sourceReads = 0;
    let staleSpawnCount = 0;
    const staleService = createTimeshiftService({
        loadCaptureRecord: () => null,
        getSource: async () => {
            sourceReads += 1;
            return {
                id: 46,
                type: 'm3u',
                enabled: true,
                connectionRevision: sourceReads === 1 ? 1 : 2,
                contentVisibility: { live: true }
            };
        },
        getChannel: async (_sourceId, itemId) => ({
            item_id: itemId,
            stream_url: 'https://provider.example/live/' + itemId + '.m3u8'
        }),
        authorizeUrl: async value => value,
        ffmpegPath: '/fake/ffmpeg',
        rootDirectory: staleRoot,
        persist: () => {},
        persistSegments: () => {},
        clearSegmentIndex: () => {},
        spawnTool: () => {
            staleSpawnCount += 1;
            return new FakeChild();
        }
    });
    try {
        await assert.rejects(
            staleService.attachChannel({ sourceId: 46, itemId: 'channel-stale', viewerId: 8 }),
            /Source changed/
        );
        assert.equal(sourceReads, 2, 'The source must be re-read before a capture is registered.');
        assert.equal(staleSpawnCount, 0, 'A capture for an outdated source revision must never start FFmpeg.');
    } finally {
        await staleService.shutdown();
        fs.rmSync(staleRoot, { recursive: true, force: true });
    }

    console.log('Timeshift service tests passed.');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});



