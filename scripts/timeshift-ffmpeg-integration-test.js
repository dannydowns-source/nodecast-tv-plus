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

async function runCapture({ codec, size, rate, pixelFormat, live = false }) {
    const ffmpegPath = resolveFFmpegPath().path;
    assert.ok(ffmpegPath, 'FFmpeg is required for the timeshift integration test.');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-dvr-ffmpeg-'));
    const media = path.join(root, 'media');
    fs.mkdirSync(media);
    let provider;
    let service;
    const requests = [];
    let sourceStartedAt;
    const windowSeconds = live ? 24 : 12;
    try {
        const generated = spawnSync(ffmpegPath, [
            '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
            'testsrc2=size=' + size + ':rate=' + rate,
            '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
            '-t', live ? '90' : '24', '-c:v', codec, '-pix_fmt', pixelFormat, '-g', String(rate * 2),
            '-preset', 'ultrafast', '-threads:v', '2',
            ...(codec === 'libx265' ? ['-x265-params', 'pools=2:frame-threads=2:log-level=error:scenecut=0'] : ['-sc_threshold', '0']),
            '-c:a', 'aac', '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0',
            '-hls_segment_filename', path.join(media, 'segment%d.ts'), path.join(media, 'index.m3u8')
        ], { encoding: 'utf8', timeout: 120000 });
        assert.equal(generated.status, 0, generated.stderr || 'Unable to create test HLS provider.');
        provider = http.createServer((req, res) => {
            requests.push(req.url);
            const match = /^\/(index\.m3u8|segment\d+\.ts)$/.exec(req.url);
            if (!match) { res.writeHead(404); res.end(); return; }
            let content = fs.readFileSync(path.join(media, match[1]));
            if (live && match[1] === 'index.m3u8') {
                // A genuinely rolling provider manifest: publish one source
                // segment every two wall-clock seconds; never signal ENDLIST.
                sourceStartedAt ??= Date.now();
                const published = Math.min(45, 6 + Math.floor((Date.now() - sourceStartedAt) / 2000));
                const first = Math.max(0, published - 6);
                const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2',
                    '#EXT-X-MEDIA-SEQUENCE:' + first];
                for (let i = first; i < published; i++) lines.push('#EXTINF:2.000,', 'segment' + i + '.ts');
                content = Buffer.from(lines.join('\n') + '\n');
            }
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
            config: { windowSeconds },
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
        const deadline = Date.now() + 60000;
        let playlist;
        let segments = [];
        do {
            playlist = await service.getPlaylist(credentials);
            segments = parsePlaylistSegments(playlist);
            if (segments.length >= (live ? 5 : 3)) break;
            await sleep(100);
        } while (Date.now() < deadline);
        assert.ok(segments.length >= (live ? 5 : 3), `The recorder did not publish enough real HLS segments. Provider requests: ${JSON.stringify(requests.slice(0,30))}; process: ${diagnostics.join(' ').replace(/https?:\/\/[^\s]+/g, '[test URL]')}`);
        const duration = segments.reduce((sum, segment) => sum + segment.durationMs, 0);
        assert.ok(duration <= windowSeconds * 1000, 'The advertised window must fit the configured duration.');
        if (live) {
            assert.ok(duration >= 19000, 'The DVR must warm up enough actual media for the 15-second target.');
            const initialName = segments.at(-1).segmentName;
            let lastName = initialName;
            let lastAdvance = Date.now();
            let advancements = 0;
            const continuousUntil = Date.now() + 35000;
            while (Date.now() < continuousUntil) {
                await sleep(1000);
                const current = parsePlaylistSegments(await service.getPlaylist(credentials));
                const name = current.at(-1)?.segmentName;
                if (name && name !== lastName) {
                    lastName = name;
                    advancements++;
                    lastAdvance = Date.now();
                }
                assert.ok(Date.now() - lastAdvance < 12000, 'Continuous capture stopped publishing segments.');
                assert.ok(current.reduce((sum, segment) => sum + segment.durationMs, 0) <= windowSeconds * 1000);
            }
            assert.ok(advancements >= 5, 'The recorder must continue producing segments beyond the reported 30-second failure.');
            assert.equal(spawnCount, 1, 'Continuous playback must still use one shared capture process.');
            assert.equal((await service.getStatus(credentials)).state, 'live');
            segments = parsePlaylistSegments(await service.getPlaylist(credentials));
            console.log('Sustained rolling HLS capture passed: 35 seconds after warmup; ' + advancements + ' new segments, one FFmpeg process.');
        }
        assert.ok(requests.some(url => url === '/index.m3u8'));
        assert.ok(requests.some(url => /^\/segment\d+\.ts$/.test(url)));
        const secondCredentials = { captureId: b.captureId, viewerId: 2, viewerLeaseId: b.viewerLeaseId };
        const file = await service.getSegmentPath({ ...secondCredentials, segmentName: segments.at(-1).segmentName });
        assert.ok(file, 'The second viewer must be able to read the shared media.');
        const decoded = spawnSync(ffmpegPath, [
            '-hide_banner', '-loglevel', 'info', '-i', file,
            '-map', '0:v:0', '-map', '0:a:0', '-t', '0.4', '-f', 'null', '-'
        ], { encoding: 'utf8', timeout: 15000 });
        assert.equal(decoded.status, 0, decoded.stderr || 'Recorded segment could not be decoded.');
        const inputVideo = decoded.stderr.split('Stream mapping:')[0];
        assert.match(inputVideo, /Video: h264[^\n]*yuv420p[ ,(]/, 'Output must use browser-compatible 8-bit H.264.');
        assert.match(inputVideo, /Audio: aac/, 'Output must use AAC audio.');
        const expectedSize = codec === 'libx265' ? '1920x1080' : size;
        assert.match(inputVideo, new RegExp('Video: h264[^\\n]*' + expectedSize),
            'UHD inputs must downscale to 1080p without upscaling HD inputs.');
        assert.equal((await service.detachViewer(credentials)).viewerCount, 1);
        assert.ok(await service.getPlaylist(secondCredentials));
        console.log('Timeshift ' + codec + ' ' + size + ' smoke test passed: shared capture, H.264/AAC, playable segments, and bounded advertised window.');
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
async function main() {
    await runCapture({ codec: 'libx264', size: '1280x720', rate: 10, pixelFormat: 'yuv420p' });
    await runCapture({ codec: 'libx265', size: '3840x2160', rate: 5, pixelFormat: 'yuv420p10le' });
    await runCapture({ codec: 'libx264', size: '320x180', rate: 10, pixelFormat: 'yuv420p', live: true });
}
main().catch(error => { console.error(error); process.exitCode = 1; });
