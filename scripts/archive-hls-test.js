'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { createArchiveHls, buildArchiveArgs } = require('../server/services/archiveHls');
const { resolveXtreamArchive } = require('../server/services/xtreamCatchup');
const { fetchWithPolicy, assertSafeOutboundUrl } = require('../server/services/outboundSecurity');

async function waitFor(service, id, state) {
    for (let i = 0; i < 200; i++) {
        const status = service.status(id, 'alice');
        if (status.state === state) return status;
        if (status.state === 'failed') throw new Error('Unexpected conversion failure');
        await delay(50);
    }
    throw new Error('Timed out waiting for ' + state);
}

async function main() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-hls-test-'));
    const args = buildArchiveArgs({ durationSeconds: 9, skipSeconds: 0.5 });
    assert.equal(args[args.indexOf('-protocol_whitelist') + 1], 'pipe');
    assert.equal(args[args.indexOf('-i') + 1], 'pipe:0');
    const fixedNow = Date.parse('2026-12-30T12:00:00Z');
    const startAt = fixedNow - 3600000 + 59500;
    const endAt = startAt + 9000;
    const provider = { source: { type: 'xtream', url: 'http://provider.example', username: 'u/a', password: 'p?x' },
        channel: { item_id: '9', data: JSON.stringify({ tv_archive: '1', tv_archive_duration: '3' }) } };
    const resolved = await resolveXtreamArchive(provider, { startAt, endAt }, fixedNow, async url => url);
    assert.equal(resolved, 'http://provider.example/timeshift/u%2Fa/p%3Fx/2/2026-12-30:11:00/9.ts');
    await assert.rejects(resolveXtreamArchive(provider, { startAt, endAt, days: 4 }, fixedNow, async url => url));
    await assert.rejects(resolveXtreamArchive(provider, { startAt, endAt: fixedNow + 1 }, fixedNow, async url => url));
    await assert.rejects(resolveXtreamArchive({ ...provider, channel: { item_id: '9', data: '{}' } }, { startAt, endAt }, fixedNow, async url => url));
    console.log('Archive resolver metadata, limits, credential encoding and minute-boundary tests passed.');

    const fixture = path.join(root, 'fixture.ts');
    const binary = require('../server/services/ffmpegBinary').resolveFFmpegPath().path;
    assert.ok(binary, 'FFmpeg required for archive integration test');
    const generated = spawnSync(binary, ['-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25',
        '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
        '-t', '13', '-c:v', 'mpeg2video', '-c:a', 'mp2', '-f', 'mpegts', fixture]);
    assert.equal(generated.status, 0, generated.stderr?.toString());
    const server = http.createServer((req, res) => {
        if (req.url === '/redirect') {
            res.writeHead(302, { Location: 'http://169.254.169.254/metadata' }).end();
        } else if (req.url === '/html') {
            res.writeHead(200, { 'Content-Type': 'text/html' }).end('not media');
        } else if (req.url === '/hang') {
            res.writeHead(200, { 'Content-Type': 'video/mp2t' });
            res.flushHeaders();
        } else {
            res.writeHead(200, { 'Content-Type': 'video/mp2t' });
            fs.createReadStream(fixture).pipe(res);
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const originalLocal = process.env.ALLOW_LOCAL_MEDIA_URLS;
    process.env.ALLOW_LOCAL_MEDIA_URLS = 'true';
    const policy = { allowPrivateHosts: [origin] };
    let clock = Date.now();
    const options = {
        rootDirectory: root, now: () => clock, resolveBinary: () => binary,
        fetchArchive: (url, signal) => fetchWithPolicy(url, { signal }, policy),
        config: { idleMs: 120000, stallMs: 10000, sweepMs: 100, minFreeBytes: 0 }
    };
    const service = createArchiveHls(options);
    const limited = createArchiveHls({ ...options, config: { ...options.config, maxBytes: 1 } });
    try {
        const url = await assertSafeOutboundUrl(origin + '/stream', policy);
        const observations=[];
        const session = service.start({ owner: 'alice', url, durationSeconds: 9, skipSeconds: 0.5, onObservation:s=>observations.push(s) });
        assert.throws(() => service.status(session.id, 'bob'), { statusCode: 404 });
        assert.throws(() => service.playlist(session.id, 'bob'), { statusCode: 404 });
        assert.throws(() => service.segment(session.id, 'alice', '../fixture.ts'), { statusCode: 404 });
        await assert.rejects(service.stop(session.id, 'bob'), { statusCode: 404 });
        assert.throws(() => service.start({ owner: 'alice', url, durationSeconds: 9 }), { statusCode: 429 });
        const other = service.start({ owner: 'bob', url, durationSeconds: 9 });
        assert.throws(() => service.start({ owner: 'carol', url, durationSeconds: 9 }), { statusCode: 429 });
        await service.stop(other.id, 'bob');
        const state = await waitFor(service, session.id, 'complete');
        assert.ok(state.segmentCount >= 2);
        assert.equal(observations.length,1);assert.ok(observations[0].mediaMs>=8800);assert.ok(observations[0].elapsedMs>0);
        const manifest = service.playlist(session.id, 'alice');
        assert.match(manifest, /#EXT-X-START:TIME-OFFSET=0/);
        assert.match(manifest, /#EXT-X-PLAYLIST-TYPE:EVENT/);
        assert.match(manifest, /#EXT-X-ENDLIST/);
        const names = manifest.split('\n').filter(line => /^segment-\d{6}\.ts$/.test(line));
        const total = [...manifest.matchAll(/#EXTINF:([\d.]+)/g)].reduce((sum, match) => sum + Number(match[1]), 0);
        assert.ok(total >= 8.8 && total <= 9.2, 'Replay duration: ' + total);
        for (const name of names) {
            const segment = service.segment(session.id, 'alice', name);
            const decoded = spawnSync(binary, ['-hide_banner','-loglevel','error','-i',segment,'-f','null','-']);
            assert.equal(decoded.status, 0, decoded.stderr?.toString());
        }
        assert.throws(() => service.segment(session.id, 'bob', names[0]), { statusCode: 404 });
        const segment = service.segment(session.id, 'alice', names[0]);
        assert.ok(fs.existsSync(segment));
        await service.stop(session.id, 'alice');
        assert.equal(fs.existsSync(segment), false);
        assert.throws(() => service.status(session.id, 'alice'), { statusCode: 404 });

        let failedObservations=0;
        for (const endpoint of ['/html', '/redirect']) {
            const rejected = service.start({ owner: 'alice', url: origin + endpoint, durationSeconds: 9, onObservation:()=>{failedObservations++;} });
            await waitFor(service, rejected.id, 'failed');
            assert.throws(() => service.playlist(rejected.id, 'alice'), { statusCode: 502 });
            await service.stop(rejected.id, 'alice');
        }
        assert.equal(failedObservations,0);
        const stalled = service.start({ owner: 'alice', url: origin + '/hang', durationSeconds: 9 });
        await delay(100);
        clock += 11000;
        service.sweep();
        await waitFor(service, stalled.id, 'failed');
        await service.stop(stalled.id, 'alice');
        const quota = limited.start({ owner: 'alice', url, durationSeconds: 9 });
        await waitFor(limited, quota.id, 'failed');
        await limited.stop(quota.id, 'alice');

        const abandoned = service.start({ owner: 'alice', url: origin + '/hang', durationSeconds: 9 });
        clock += 120001;
        service.sweep();
        await assert.rejects(service.stop(abandoned.id, 'alice'), { statusCode: 404 });
        await service.shutdown();
        assert.deepEqual(fs.readdirSync(root), ['fixture.ts']);
        assert.throws(() => service.start({ owner: 'alice', url, durationSeconds: 9 }), { statusCode: 503 });
        console.log('Real FFmpeg archive conversion, independent segment decoding, isolation, cancellation, redirect rejection, stall, quota and expiry tests passed.');
    } finally {
        await Promise.all([service.shutdown(), limited.shutdown()]);
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        if (originalLocal === undefined) delete process.env.ALLOW_LOCAL_MEDIA_URLS;
        else process.env.ALLOW_LOCAL_MEDIA_URLS = originalLocal;
        fs.rmSync(root, { recursive: true, force: true });
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
