'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function element() {
    return { addEventListener() {}, setAttribute() {}, classList: { toggle() {} } };
}
async function main() {
    const sandbox = { window: {}, setTimeout, clearTimeout };
    vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/components/TimeshiftControls.js'), 'utf8'), sandbox);
    const Controls = sandbox.window.TimeshiftControls;
    const video = {
        addEventListener() {},
        seekable: { length: 2, start: index => [100, 125][index], end: index => [120, 200][index] },
        currentTime: 150,
        play: async () => { video.played = true; }
    };
    const channel = { sourceId: 7, streamId: 'nine' };
    const player = { video, currentChannel: channel, hls: { liveSyncPosition: 190 } };
    const elements = { toggle: element(), row: element(), seek: element(), goLive: element(), status: element(), disk: element(), diskMeter: element(), diskLabel: element() };
    let update;
    let closed = 0;
    let failed = 0;
    const controls = new Controls(player, elements, {
        createClient: onStatus => {
            update = onStatus;
            return {
                attach: async (sourceId, itemId) => {
                    assert.equal(sourceId, 7);
                    assert.equal(itemId, 'nine');
                    update({ state: 'warming_up' });
                },
                getPlaylistUrl: () => '/lease/playlist',
                close: async () => { closed++; }
            };
        }
    });
    assert.equal(elements.toggle.disabled, false);
    const starting = controls.start(channel, () => failed++);
    update({ state: 'live', segmentCount: 2 });
    assert.equal(controls.ready, false);
    update({ state: 'live', segmentCount: 3, disk: { availablePercent: 31.45 } });
    assert.equal(await starting, '/lease/playlist');
    assert.equal(elements.status.textContent, '-0:40');
    assert.equal(elements.diskMeter.value, 31.45);
    assert.equal(elements.diskLabel.textContent, '31.4% disk free');
    controls.seek(250); // Target 122.5 lies in a gap; seek to 125.
    assert.equal(video.currentTime, 125);
    controls.goLive();
    assert.equal(video.currentTime, 190);
    assert.equal(video.played, true);
    assert.equal(elements.status.textContent, 'LIVE');
    update({ state: 'failed' });
    assert.equal(failed, 1);
    controls.stop();
    assert.equal(closed, 1);
    const canceled = controls.start(channel, () => failed++);
    controls.stop();
    assert.equal(await canceled, null);
    assert.equal(closed, 2);
    console.log('Timeshift controls tests passed.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
