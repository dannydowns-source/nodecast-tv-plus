const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Live TV deletes the previous transcode session before it starts the next
// channel. HLS.js keeps refreshing a live playlist on its own timer, so it must
// be released before the deletion is sent; otherwise a refresh that lands
// while the deletion is in flight requests a playlist that no longer exists.

const events = [];
let releaseDelete;
const context = {
    AbortController,
    console: { ...console, log: () => {} },
    document: {},
    fetch: (url, options = {}) => {
        events.push(`fetch ${options.method || 'GET'} ${url}`);
        if (options.method === 'DELETE') {
            return new Promise(resolve => {
                releaseDelete = () => resolve({ ok: true });
            });
        }
        return Promise.resolve({ ok: true });
    },
    Hls: {},
    localStorage: {},
    navigator: { userAgent: '' },
    NodeCastUrl: { resolve: value => value },
    PlaybackQuality: {},
    URL,
    URLSearchParams,
    window: {},
    clearInterval: () => {},
    setInterval: () => 42
};

vm.createContext(context);
vm.runInContext(
    fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'components', 'VideoPlayer.js'), 'utf8'),
    context,
    { filename: 'VideoPlayer.js' }
);

function fakeHls(name) {
    return {
        destroyed: false,
        destroy() {
            this.destroyed = true;
            events.push(`destroy ${name}`);
        }
    };
}

function newPlayer() {
    const player = Object.create(context.window.VideoPlayer.prototype);
    player.playbackLeaseHeartbeatTimer = null;
    return player;
}

async function run() {
    // A transcoded channel is playing and the viewer switches channel.
    const player = newPlayer();
    const hls = fakeHls('session-hls');
    let recoveryDisposed = false;
    player.hls = hls;
    player.audioRecovery = { dispose: () => { recoveryDisposed = true; } };
    player.currentSessionId = 'previous-session';

    const stopping = player.stopTranscodeSession();

    assert.deepEqual(events, [
        'destroy session-hls',
        'fetch DELETE /api/transcode/previous-session'
    ], 'HLS.js must be released before the session deletion is sent.');
    assert.equal(player.hls, null,
        'No HLS.js instance may remain to refresh the playlist while the deletion is in flight.');
    assert.equal(player.audioRecovery, null);
    assert.equal(recoveryDisposed, true);
    assert.equal(player.currentSessionId, null);

    releaseDelete();
    await stopping;

    // Direct HLS playback has no transcode session; stopping the (absent)
    // session must leave it alone.
    events.length = 0;
    const direct = newPlayer();
    const directHls = fakeHls('direct-hls');
    direct.hls = directHls;
    direct.currentSessionId = null;
    await direct.stopTranscodeSession();
    assert.equal(directHls.destroyed, false, 'Direct HLS playback must not be torn down without a session.');
    assert.equal(direct.hls, directHls);
    assert.deepEqual(events, []);

    // Actual player config: seconds-based timings must not be mixed with
    // HLS.js's count-based options; DVR must not snap rewound viewers live.
    const buffered = newPlayer();
    buffered.settings = buffered.getDefaultSettings();
    assert.equal(buffered.getLiveBufferSeconds(), 15);
    let configured, recoveryOptions;
    context.Hls = class {
        constructor(config) { configured = config; this.config = config; this.listeners = new Map(); }
        on(event, handler) { this.listeners.set(event, handler); }
    };
    context.Hls.Events = { LEVEL_SWITCHING: 'level-switching' };
    context.HlsAudioRecovery = class {
        constructor(_hls, _video, _events, _current, options) { recoveryOptions = options; }
        dispose() {}
    };
    buffered.getCaptionTracks = () => ({ bindHls() {} });
    buffered.createActiveHls(1, true);
    assert.equal(configured.liveSyncDuration, 15);
    assert.equal(configured.liveMaxLatencyDuration, Infinity);
    assert.equal(configured.liveSyncDurationCount, undefined);
    assert.equal(configured.liveMaxLatencyDurationCount, undefined);
    assert.equal(configured.maxLiveSyncPlaybackRate, 1);
    assert.equal(recoveryOptions.recoverOnDiscontinuity, false);
    assert.equal(recoveryOptions.enableStallRecovery, true);
    assert.equal(recoveryOptions.monitorLiveProgress, false);
    assert.equal(buffered.hls.listeners.size, 0);
    assert.equal(Object.hasOwn(buffered.settingsForSave(), 'liveBufferSeconds'), false,
        'Volume autosaves in another tab must not overwrite the separately saved buffer.');
    buffered.settings.liveBufferSeconds = 30;
    buffered.createActiveHls(1);
    assert.equal(configured.liveSyncDuration, 30);
    assert.equal(configured.liveMaxLatencyDuration, 60);
    assert.equal(configured.maxBufferLength, 40);
    assert.equal(recoveryOptions.recoverOnDiscontinuity, true);
    assert.equal(recoveryOptions.monitorLiveProgress, true);
    assert.equal(typeof buffered.hls.listeners.get(context.Hls.Events.LEVEL_SWITCHING), 'function');
    buffered.settings.liveBufferSeconds = -100;
    assert.equal(buffered.getLiveBufferSeconds(), 15);
    buffered.createActiveHls(1, false, true);
    assert.equal(configured.liveSyncDuration, undefined);
    assert.equal(configured.startPosition, 0);
    assert.equal(configured.liveMaxLatencyDurationCount, Infinity);
    assert.equal(recoveryOptions.enableStallRecovery, false);
    assert.equal(recoveryOptions.monitorLiveProgress, false);
    assert.equal(buffered.hls.listeners.size, 0);

    // Exercise the Settings page's real change handler, including rollback
    // when the authenticated persistence request fails.
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public/js/pages/Settings.js'), 'utf8'), context);
    const elements = new Map();
    context.document.getElementById = id => {
        if (!elements.has(id)) elements.set(id, {
            addEventListener(type, handler) { this[type] = handler; }
        });
        return elements.get(id);
    };
    const page = Object.create(context.window.SettingsPage.prototype);
    buffered.settings.liveBufferSeconds = 15;
    page.app = { player: buffered };
    const updates = [];
    context.API = { settings: { update: async update => {
        updates.push(JSON.parse(JSON.stringify(update)));
        return update;
    } } };
    page.initPlayerSettings();
    const select = elements.get('setting-live-buffer-seconds');
    assert.equal(select.value, '15');
    select.value = '20';
    await select.change();
    assert.deepEqual(updates, [{liveBufferSeconds: 20}]);
    assert.equal(buffered.settings.liveBufferSeconds, 20);
    assert.equal(select.disabled, false);
    context.API.settings.update = async () => { throw new Error('offline'); };
    select.value = '30';
    await select.change();
    assert.equal(select.value, '20');
    assert.equal(buffered.settings.liveBufferSeconds, 20);
    assert.match(elements.get('live-buffer-save-status').textContent, /Could not save/);

    console.log('Player session handoff, live buffer configuration and settings controls tests passed.');
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
