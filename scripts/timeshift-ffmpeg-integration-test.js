'use strict';

// End-to-end recorder smoke test with a generated local HLS provider. No
// third-party stream, credentials, or music are required.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { resolveFFmpegPath } = require('../server/services/ffmpegBinary');
const { assertSafeOutboundUrl } = require('../server/services/outboundSecurity');

process.env.ALLOW_LOCAL_MEDIA_URLS = 'true';
const providerUrls = [];
// The production checkpoint still validates every outbound request. As in the
// existing media-tool-network test, only its configured-source lookup is
// replaced to permit this test's own loopback provider.
const mediaAccessPath = require.resolve('../server/services/mediaAccess');
require.cache[mediaAccessPath] = {
    id: mediaAccessPath,
    filename: mediaAccessPath,
    loaded: true,
    exports: {
        configuredSourceUrls: async () => providerUrls.slice(),
        authorizeMediaUrl: value => assertSafeOutboundUrl(value, { allowPrivateHosts: providerUrls })
    }
};
const mediaToolNetwork = require('../server/services/mediaToolNetwork');
const { createTimeshiftService, parsePlaylistSegments } = require('../server/services/timeshiftService');

async function main() {
    const ffmpegPath = resolveFFmpegPath().path;
    assert.ok(ffmpegPath, 'FFmpeg is required for the timeshift integration test.');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-dvr-ffmpeg-'));
    const media = path.join(root, 'media');
    fs.mkdirSync(media);
    let provider;
    let service;
    const requests = [];
    try {
        const generated = spawnSync(ffmpegPath, [
            '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
            'testsrc2=size=160x90:rate=10', '-t', '24', '-c:v', 'libx264', '-g', '20',
            '-sc_threshold', '0', '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0',
            '-hls_segment_filename', path.join(media, 'segment%d.ts'), path.join(media, 'index.m3u8')
        ], { encoding: 'utf8', timeout: 30000 });
        assert.equal(generated.status, 0, generated.stderr || 'Unable to create test HLS provider.');
        provider = http.createServer((req, res) => {
            requests.push(req.url);
            const match = /^\/(index\.m3u8|segment\d+\.ts)$/.exec(req.url);
            if (!match) { res.writeHead(404); res.end(); return; }
            const content = fs.readFileSync(path.join(media, match[1]));
            res.writeHead(200, {
                'content-type': match[1].endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
                'content-length': content.length
            });
            res.end(content);
        });
        await new Promise((resolve, reject) => {
            provider.once('error', reject);
            provider.listen(0, '127.0.0.1', resolve);
        });
        const sourceUrl = 'http://127.0.0.1:' + provider.address().port + '/index.m3u8';
        providerUrls.push(sourceUrl);
        await mediaToolNetwork.start();

        let spawnCount = 0;
        const diagnostics = [];
        const version = spawnSync(ffmpegPath, ['-version'], { encoding: 'utf8' });
        console.log(version.stdout?.split('\n')[0]);
        service = createTimeshiftService({
            getSource: async () => ({ id: 1, type: 'm3u', enabled: true, connectionRevision: 1 }),
            getChannel: async (_sourceId, itemId) => ({ item_id: itemId, stream_url: sourceUrl }),
            authorizeUrl: value => assertSafeOutboundUrl(value, { allowPrivateHosts: providerUrls }),
            rootDirectory: path.join(root, 'capture'),
            ffmpegPath,
            config: { windowSeconds: 12 },
            loadCaptureRecord: () => null,
            persist: () => {},
            persistSegments: () => {},
            clearSegmentIndex: () => {},
            deleteCaptureRecord: () => {},
            spawnTool: (...args) => {
                spawnCount++;
                const child = mediaToolNetwork.spawnMediaTool(...args);
                child.stderr?.on('data', chunk => { if (diagnostics.length < 20) diagnostics.push(String(chunk).slice(0, 2000)); });
                child.once('close', (code, signal) => diagnostics.push(`exit=${code} signal=${signal}`));
                return child;
            }
        });
        const [a, b] = await Promise.all([
            service.attachChannel({ sourceId: 1, itemId: 'synthetic', viewerId: 1 }),
            service.attachChannel({ sourceId: 1, itemId: 'synthetic', viewerId: 2 })
        ]);
        assert.equal(a.captureId, b.captureId);
        assert.equal(spawnCount, 1);
        const credentials = { captureId: a.captureId, viewerId: 1, viewerLeaseId: a.viewerLeaseId };
        const deadline = Date.now() + 20000;
        let playlist;
        let segments = [];
        do {
            playlist = await service.getPlaylist(credentials);
            segments = parsePlaylistSegments(playlist);
            if (segments.length >= 3) break;
            await sleep(100);
        } while (Date.now() < deadline);
        assert.ok(segments.length >= 3, `The recorder did not publish three real HLS segments. Provider requests: ${JSON.stringify(requests.slice(0,30))}; process: ${diagnostics.join(' ').replace(/https?:\/\/[^\s]+/g, '[test URL]')}`);
        const duration = segments.reduce((sum, segment) => sum + segment.durationMs, 0);
        assert.ok(duration <= 12000, 'The advertised window must fit the configured duration.');
        assert.ok(requests.some(url => url === '/index.m3u8'));
        assert.ok(requests.some(url => /^\/segment\d+\.ts$/.test(url)));
        const secondCredentials = { captureId: b.captureId, viewerId: 2, viewerLeaseId: b.viewerLeaseId };
        const file = await service.getSegmentPath({ ...secondCredentials, segmentName: segments.at(-1).segmentName });
        assert.ok(file, 'The second viewer must be able to read the shared media.');
        const decoded = spawnSync(ffmpegPath, [
            '-hide_banner', '-loglevel', 'error', '-i', file, '-frames:v', '1', '-f', 'null', '-'
        ], { encoding: 'utf8', timeout: 15000 });
        assert.equal(decoded.status, 0, decoded.stderr || 'Recorded segment could not be decoded.');
        assert.equal((await service.detachViewer(credentials)).viewerCount, 1);
        assert.ok(await service.getPlaylist(secondCredentials));
        console.log('Timeshift real FFmpeg smoke test passed: shared capture, playable segments, and bounded advertised window.');
    } finally {
        if (service) await service.shutdown();
        await mediaToolNetwork.stop();
        if (provider) {
            provider.closeAllConnections?.();
            await new Promise(resolve => provider.close(resolve));
        }
        fs.rmSync(root, { recursive: true, force: true });
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
