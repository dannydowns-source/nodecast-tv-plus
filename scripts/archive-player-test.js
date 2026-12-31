'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const sandbox = { window: {}, AbortController, console, setTimeout, clearTimeout, setInterval, clearInterval,
    NodeCastUrl: { resolve: url => '/base' + url } };
for (const file of ['ArchiveClient', 'VideoPlayer', 'ChannelList', 'CatchupPolicy', 'EpgGuide']) {
    vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/components/' + file + '.js'), 'utf8'), sandbox);
}
const { ArchiveClient, VideoPlayer, ChannelList, EpgGuide } = sandbox.window;
const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const session = { id: 'replay', playlistUrl: '/base/api/archive/replay/index.m3u8', statusUrl: '/status', stopUrl: '/stop' };

async function main() {
    const calls = [];
    const client = new ArchiveClient({ pollMs: 1, fetcher: async (url, opts) => {
        calls.push([url, opts]);
        if (url.endsWith('/start')) return response(session, 201);
        if (url === '/status') return response({ ready: true });
        return response(null, 204);
    } });
    const programme = { startAt: 1, endAt: 2, offsetMinutes: -60, days: 2 };
    assert.equal(await client.start(7, '9', programme), session.playlistUrl);
    assert.equal(calls[0][0], '/base/api/archive/sources/7/start');
    assert.deepEqual(JSON.parse(calls[0][1].body), { ...programme, itemId: '9' });
    assert.equal(calls[0][1].credentials, 'same-origin');
    await client.close();
    assert.equal(calls[2][0], '/stop');
    assert.equal(calls[2][1].method, 'POST');

    let finishStart;
    const stale = [];
    const switching = new ArchiveClient({ fetcher: async (url, opts) => {
        stale.push([url, opts]);
        if (url.endsWith('/start')) return new Promise(resolve => { finishStart = resolve; });
        return response(null, 204);
    } });
    const starting = switching.start(7, '9', programme);
    const closing = switching.close();
    finishStart(response(session, 201));
    assert.equal(await starting, null);
    await closing;
    assert.equal(stale.length, 2);
    assert.equal(stale[1][0], '/stop');

    const channelList = Object.create(ChannelList.prototype);
    sandbox.API = { proxy: { xtream: {
        liveCategories: async () => [{ category_id: '1', category_name: 'News' }],
        liveStreams: async () => [{ stream_id: '9', category_id: '1', tv_archive: '1', tv_archive_duration: '3' }]
    } } };
    const mapped = (await channelList.fetchSourceChannels(7, 'xtream')).channels[0];
    const bounded = channelList._mapBoundedChannel({ stream_id: '9', tv_archive: '1', tv_archive_duration: '3' }, { id: 7, type: 'xtream' });
    assert.equal(EpgGuide.prototype.archiveDays(mapped), 3);
    assert.equal(EpgGuide.prototype.archiveDays(bounded), 3);
    assert.equal(EpgGuide.prototype.archiveDays({ ...mapped, sourceType: 'm3u' }), 0);

    // Run the real player's archive branch, not just the client helper.
    let playback;
    let closed = 0;
    sandbox.window.ArchiveClient = class {
        async start(sourceId, itemId, request) {
            assert.equal(sourceId, 7); assert.equal(itemId, '9'); assert.equal(request, programme);
            return session.playlistUrl;
        }
        async close() { closed++; }
    };
    const player = Object.create(VideoPlayer.prototype);
    Object.assign(player, {
        _playId: 0, finishBrowserPlayback() {}, stopTranscodeSession: async () => {},
        stop() {}, updateQualityMenu() {}, updateTranscodeStatus() {}, updateNowPlaying() {},
        showNowPlayingOverlay() {}, overlay: { classList: { add() {} } },
        playHls: (url, options) => { playback = { url, options }; },
        video: { pause() {}, removeAttribute() {}, load() {} }
    });
    await player.play({ ...mapped, type: 'archive', archiveRequest: programme }, null, { throwOnError: true });
    assert.equal(playback.url, session.playlistUrl);
    assert.equal(playback.options.archive, true);
    assert.equal(player.currentUrl, session.playlistUrl);
    await player.stopArchiveSession();
    assert.equal(closed, 1);

    let hlsConfig;
    sandbox.Hls = class { constructor(config) { hlsConfig = config; } };
    sandbox.Hls.Events = {};
    sandbox.HlsAudioRecovery = class {};
    player.getHlsConfig = () => ({ liveMaxLatencyDurationCount: 10 });
    player.getCaptionTracks = () => ({ bindHls() {} });
    player.createActiveHls(1, false, true);
    assert.equal(hlsConfig.startPosition, 0);
    assert.equal(hlsConfig.liveMaxLatencyDurationCount, Infinity);
    assert.equal(hlsConfig.maxLiveSyncPlaybackRate, 1);
    console.log('Archive browser client, stale-start cancellation, guide metadata mapping and player HLS startup tests passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });

