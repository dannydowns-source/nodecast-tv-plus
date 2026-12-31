const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const HlsAudioRecovery = require('../public/js/components/HlsAudioRecovery');

const events = {
    FRAG_CHANGED: 'frag-changed', DESTROYING: 'destroying',
    MANIFEST_LOADING: 'manifest-loading', MEDIA_ATTACHED: 'media-attached'
};

function fixture({ chromium = true, paused = false, recoverOnDiscontinuity = true } = {}) {
    let time = 0, current = true, captions = 0, id = 0;
    const timers = new Map();
    const positions = [];
    const loadPositions = [];
    const video = Object.assign(new EventTarget(), {
        paused, ended: false, seeking: false, currentTime: 23.5, playCalls: 0, pauseCalls: 0,
        async play() { this.playCalls++; this.paused = false; },
        pause() { this.pauseCalls++; this.paused = true; }
    });
    const hls = Object.assign(new EventEmitter(), {
        config: { startPosition: -1 },
        startLoad(position) { loadPositions.push(position); },
        recoverMediaError() {
            positions.push(this.config.startPosition);
            video.paused = true;
        }
    });
    const recovery = new HlsAudioRecovery(hls, video, events, () => current, {
        chromium, recoverOnDiscontinuity, enableStallRecovery: true,
        now: () => time,
        setTimer: (action, delay) => { timers.set(++id, { action, at: time + delay }); return id; },
        clearTimer: handle => timers.delete(handle),
        beforeRecovery: () => () => { captions++; }
    });
    const advance = delta => {
        const end = time + delta;
        for (;;) {
            const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
            if (!next) break;
            timers.delete(next[0]);
            time = next[1].at;
            next[1].action();
        }
        time = end;
    };
    const frag = (cc, options = {}) => hls.emit(events.FRAG_CHANGED, null, { frag: { cc, sn: 1, type: 'main', ...options } });
    const attach = () => hls.emit(events.MEDIA_ATTACHED);
    const mediaError = (fatal, details) => recovery.requestMediaError({ type: 'media', fatal, details }, 'media');
    return { video, hls, recovery, positions, loadPositions, advance, frag, attach, mediaError,
        captionRestores: () => captions, replace: () => { current = false; } };
}

{
    const f = fixture();
    f.frag(4);
    f.frag(5, { sn: 'initSegment' });
    f.frag(5, { type: 'audio' });
    f.advance(0);
    assert.equal(f.positions.length, 0);
    f.frag(5);
    f.frag(5);
    assert.equal(f.mediaError(true), true);
    f.advance(0);
    assert.deepEqual(f.positions, [23.5]);
    f.attach();
    assert.equal(f.hls.config.startPosition, -1);
    assert.equal(f.video.playCalls, 1);
    assert.equal(f.captionRestores(), 1);
    f.frag(5);
    f.advance(2000);
    assert.equal(f.positions.length, 1);
}

{
    const f = fixture({ paused: true });
    f.frag(1);
    f.frag(2);
    f.advance(0);
    assert.equal(f.positions.length, 0, 'A discontinuity must not restart paused playback.');
    f.video.paused = false;
    f.video.dispatchEvent(new Event('playing'));
    f.advance(0);
    assert.equal(f.positions.length, 1);
    assert.equal(f.recovery.togglePendingPlayback(), true);
    f.attach();
    assert.equal(f.video.playCalls, 0);
    assert.equal(f.video.pauseCalls, 1, 'A pause during attachment must win over the earlier resume intent.');
}

{
    const f = fixture({ chromium: false, paused: true });
    f.frag(1);
    f.frag(2);
    f.advance(0);
    assert.equal(f.positions.length, 0);
    assert.equal(f.mediaError(false, 'bufferStalledError'), false);
    for (let i = 0; i < 3; i++) {
        assert.equal(f.mediaError(true), true);
        assert.equal(f.mediaError(true), true);
        f.advance(i ? 2000 : 0);
        f.attach();
    }
    assert.equal(f.mediaError(true), false);
    assert.equal(f.positions.length, 3);
    assert.equal(f.video.playCalls, 0);
    f.advance(30000);
    assert.equal(f.mediaError(true), true);
}

{
    const f = fixture();
    f.frag(1);
    f.frag(2);
    f.replace();
    f.advance(0);
    assert.equal(f.positions.length, 0);
    f.hls.emit(events.DESTROYING);
    assert.equal(f.hls.listenerCount(events.FRAG_CHANGED), 0);
}

{
    const f = fixture();
    f.mediaError(true);
    f.advance(0);
    f.replace();
    f.attach();
    assert.equal(f.hls.config.startPosition, -1);
    assert.equal(f.captionRestores(), 0);
    assert.equal(f.video.playCalls, 0);
}

{
    const f = fixture();
    f.mediaError(true);
    f.advance(0);
    f.advance(6000);
    assert.equal(f.hls.listenerCount(events.MEDIA_ATTACHED), 1, 'Slow reattachment must not discard the user’s playback intent.');
    f.attach();
    assert.equal(f.hls.config.startPosition, -1);
    assert.equal(f.video.playCalls, 1);
    assert.equal(f.captionRestores(), 1);
    f.hls.emit(events.MANIFEST_LOADING);
    assert.equal(f.hls.listenerCount(events.MEDIA_ATTACHED), 0);
    f.advance(15000);
    assert.equal(f.positions.length, 1);
}

async function resumeAndStallRegressions() {
    // The original code swallowed an AbortError after media reattachment.
    const f = fixture();
    f.video.play = async function () {
        this.playCalls++;
        if (this.playCalls === 1) throw Object.assign(new Error('Media source still switching'), { name: 'AbortError' });
        this.paused = false;
    };
    f.mediaError(true);
    f.advance(0);
    f.attach();
    await Promise.resolve();
    assert.equal(f.video.paused, true);
    f.video.dispatchEvent(new Event('canplay'));
    await Promise.resolve();
    assert.equal(f.video.playCalls, 2);
    assert.equal(f.video.paused, false, 'Unexpected detach-induced pause must resume when playable.');

    const paused = fixture();
    paused.video.play = async function () { this.playCalls++; throw Object.assign(new Error('Not ready'), {name:'AbortError'}); };
    paused.mediaError(true);
    paused.advance(0);
    paused.attach();
    await Promise.resolve();
    assert.equal(paused.recovery.togglePendingPlayback(), true);
    paused.video.dispatchEvent(new Event('canplay'));
    paused.advance(20000);
    assert.equal(paused.video.playCalls, 1, 'Explicit pause cancels automatic retries.');

    const blocked = fixture();
    blocked.video.play = async function () { this.playCalls++; throw Object.assign(new Error('Autoplay blocked'), {name:'NotAllowedError'}); };
    blocked.mediaError(true);
    blocked.advance(0);
    blocked.attach();
    await Promise.resolve();
    blocked.video.dispatchEvent(new Event('canplay'));
    blocked.advance(20000);
    assert.equal(blocked.video.playCalls, 1, 'Browser autoplay policy must not be bypassed.');

    const late = fixture();
    late.mediaError(true);
    late.advance(15000);
    assert.equal(late.video.playCalls, 1, 'Missing attachment notification must not silently leave video paused.');
    await Promise.resolve();

    const dvr = fixture({ recoverOnDiscontinuity: false });
    dvr.frag(1);
    dvr.frag(2);
    dvr.advance(0);
    assert.equal(dvr.positions.length, 0, 'Normalized DVR discontinuities do not require speculative decoder resets.');
    dvr.video.dispatchEvent(new Event('playing'));
    dvr.video.dispatchEvent(new Event('waiting'));
    dvr.advance(12000);
    assert.deepEqual(dvr.loadPositions, [23.5], 'A sustained underrun restarts loading at the existing playback position.');
    dvr.video.dispatchEvent(new Event('waiting'));
    dvr.video.pause();
    dvr.video.dispatchEvent(new Event('pause'));
    dvr.advance(30000);
    assert.deepEqual(dvr.loadPositions, [23.5], 'Intentional pause must not restart playback.');

    const progressing = fixture();
    progressing.video.dispatchEvent(new Event('playing'));
    progressing.video.dispatchEvent(new Event('waiting'));
    progressing.video.currentTime += 1;
    progressing.video.dispatchEvent(new Event('timeupdate'));
    progressing.advance(15000);
    assert.equal(progressing.loadPositions.length, 0);

    const stuckDecoder = fixture();
    stuckDecoder.video.buffered = {length: 1, start: () => 0, end: () => 30};
    stuckDecoder.video.dispatchEvent(new Event('playing'));
    stuckDecoder.video.dispatchEvent(new Event('waiting'));
    stuckDecoder.advance(12000);
    assert.deepEqual(stuckDecoder.positions, [23.5], 'A decoder stall with media already buffered refreshes the decoder.');
    stuckDecoder.attach();
    assert.equal(stuckDecoder.video.playCalls, 1);
    console.log('HLS recovery, late attachment, resume retry, pause intent, and sustained stall tests passed.');
}
resumeAndStallRegressions().catch(error => { console.error(error); process.exitCode = 1; });
