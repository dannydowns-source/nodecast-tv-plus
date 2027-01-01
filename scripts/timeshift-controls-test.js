'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function element() {
    return { style: {}, addEventListener() {}, setAttribute() {}, classList: { toggle() {} } };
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
    let attachedOptions;
    let attaches = 0;
    const controls = new Controls(player, elements, {
        createClient: onStatus => {
            update = onStatus;
            return {
                attach: async (sourceId, itemId, options) => {
                    attaches++;
                    attachedOptions = options;
                    assert.equal(sourceId, 7);
                    assert.equal(itemId, 'nine');
                    update({ state: 'warming_up' });
                },
                getPlaylistUrl: () => '/lease/playlist',
                close: async () => { closed++; },
                closeForHandoff: async () => { closed++; return true; }
            };
        }
    });
    assert.equal(elements.toggle.disabled, false);
    const starting = controls.start(channel, () => failed++);
    await new Promise(setImmediate);
    update({ state: 'live', segmentCount: 2 });
    assert.equal(controls.ready, false);
    update({ state: 'live', segmentCount: 3, bufferDurationMs: 12000 });
    assert.equal(controls.ready, false, '15-second target needs at least 19 seconds of media.');
    update({ state: 'live', segmentCount: 5, bufferDurationMs: 18000 });
    assert.equal(controls.ready, false, 'Segment count alone must not overstate buffer duration.');
    update({ state: 'live', segmentCount: 5, bufferDurationMs: 20000, disk: { availablePercent: 31.45 } });
    assert.equal(await starting, '/lease/playlist');
    assert.equal(elements.status.textContent, '-0:40 · 1:25 available');
    assert.equal(elements.diskMeter.value, 31.45);
    assert.equal(elements.diskLabel.textContent, '31.4% disk free');
    assert.match(elements.seek.style.background, /linear-gradient/);
    assert.match(elements.seek.style.background, /#34d399/);
    assert.equal(elements.seek.title, '1:25 available to rewind (green)');
    assert.equal(elements.seek.value, '994', 'Thumb must be positioned on the fixed two-hour scale.');
    controls.seek(0); // Undownloaded history clamps to the first playable segment.
    assert.equal(video.currentTime, 100);
    controls.seek(1000 * (122.5 - (190 - 7200)) / 7200);
    assert.equal(video.currentTime, 125, 'A click in a discontinuity snaps to the next playable segment.');
    // A rolling manifest can evict media even if MSE reports a broad range.
    player.hls.currentLevel = 0;
    player.hls.levels = [{ details: { fragments: [{ start: 130, duration: 70 }] } }];
    controls.render();
    assert.equal(elements.seek.title, '1:00 available to rewind (green)');
    controls.seek(0);
    assert.equal(video.currentTime, 130);
    delete player.hls.levels;
    video.seekable = { length: 1, start: () => 0, end: () => 8000 };
    player.hls.liveSyncPosition = 8000;
    controls.render();
    controls.seek(0);
    assert.equal(video.currentTime, 800, 'Never expose more than 120 minutes.');
    assert.equal(elements.seek.title, '120:00 available to rewind (green)');
    assert.equal(elements.seek.style.background, '#34d399');
    video.seekable = { length: 2, start: index => [100, 125][index], end: index => [120, 200][index] };
    player.hls.liveSyncPosition = 190;
    controls.goLive();
    assert.equal(video.currentTime, 190);
    assert.equal(video.played, true);
    assert.equal(elements.status.textContent, 'LIVE · 1:25 available');
    update({ state: 'failed' });
    assert.equal(failed, 1);
    controls.stop();
    assert.equal(closed, 1);
    const canceled = controls.start(channel, () => failed++);
    controls.stop();
    assert.equal(await canceled, null);
    assert.equal(closed, 1, 'Canceled initialization must not create a client.');
    player.getLiveBufferSeconds = () => 10;
    const faster = controls.start(channel, () => failed++);
    await new Promise(setImmediate);
    update({ state: 'live', segmentCount: 4, bufferDurationMs: 16000 });
    assert.equal(await faster, '/lease/playlist');
    controls.stop();
    player.getLiveBufferSeconds = () => 30;
    const safer = controls.start(channel, () => failed++);
    await new Promise(setImmediate);
    update({ state: 'live', segmentCount: 8, bufferDurationMs: 32000 });
    assert.equal(controls.ready, false);
    update({ state: 'live', segmentCount: 9, bufferDurationMs: 36000 });
    assert.equal(await safer, '/lease/playlist');
    controls.stop();
    player.getLiveBufferSeconds = () => 15;
    const countBefore = attaches;
    const instant = controls.start(channel, () => failed++, {profile:'hevc-fmp4', instantStartupSeconds:5});
    await new Promise(setImmediate);
    update({state:'live',segmentCount:1,bufferDurationMs:12000});
    assert.equal(controls.ready,false,'One complete segment is never enough for early start.');
    update({state:'live',segmentCount:7});
    assert.equal(controls.ready,false,'InstantPlay cannot infer duration from segment count.');
    update({state:'live',segmentCount:2,bufferDurationMs:8000});
    assert.equal(controls.ready,false,'Default 5-second delay needs an extra complete-segment margin.');
    update({state:'live',segmentCount:3,bufferDurationMs:12000});
    assert.equal(await instant,'/lease/playlist');
    assert.equal(controls.ready,true);
    assert.equal(controls.bufferPrepared,false);
    assert.match(elements.status.textContent,/DVR preparing/);
    assert.equal(attaches,countBefore+1,'One upstream DVR capture only.');
    assert.equal(attachedOptions.profile,'hevc-fmp4');
    assert.equal('instantStartupSeconds' in attachedOptions,false,'Client-only preference is not sent to provider capture API.');
    update({state:'live',segmentCount:5,bufferDurationMs:20000});
    assert.equal(controls.bufferPrepared,true);
    assert.doesNotMatch(elements.status.textContent,/DVR preparing/);
    assert.equal(attaches,countBefore+1,'Buffer readiness must not reconnect.');
    controls.stop();
    const immediate=controls.start(channel,()=>failed++,{instantStartupSeconds:0});
    await new Promise(setImmediate);
    update({state:'live',segmentCount:2,bufferDurationMs:7999});
    assert.equal(controls.ready,false);
    update({state:'live',segmentCount:2,bufferDurationMs:8000});
    assert.equal(await immediate,'/lease/playlist');
    controls.stop();
    const maximum=controls.start(channel,()=>failed++,{instantStartupSeconds:30});
    await new Promise(setImmediate);
    update({state:'live',segmentCount:8,bufferDurationMs:32000});
    assert.equal(controls.ready,false);
    update({state:'live',segmentCount:9,bufferDurationMs:36000});
    assert.equal(await maximum,'/lease/playlist');
    controls.stop();
    player.currentChannel = { type: 'archive' };
    controls.render();
    assert.equal(elements.seek.style.background, 'rgba(255, 255, 255, 0.30)');
    controls.seek(50);
    assert.equal(video.currentTime, 105, 'Archive seeking must retain its own scale.');
    console.log('Timeshift controls tests passed.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
