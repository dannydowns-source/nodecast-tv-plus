'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const context = {
    window: { TimeshiftControls: { supports: c => c.type !== 'archive' }, dispatchEvent() {} },
    AbortController, CustomEvent: class {}, console: { log() {}, warn() {}, error() {} },
    PlaybackQuality: { getHeight: quality => ({ '1080p':1080, '2160p':2160 }[quality] || 0) }
};
vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/components/VideoPlayer.js'), 'utf8'), context);
const proto = context.window.VideoPlayer.prototype;
const channel = { sourceId: 1, streamId:'one', sourceType:'xtream' };
const url = 'https://example.invalid/live/one.m3u8';
const hevc = {video:'hevc', audio:'aac', width:3840, height:2160, container:'hls'};
const hd = {video:'h264',audio:'aac',width:1920,height:1080,container:'hls'};
const tick = () => new Promise(setImmediate);
function player(info=hevc) {
    const p = Object.create(proto), events = [];
    const el = {classList:{add(){},remove(){}}};
    Object.assign(p, {
        _playId:0, events, settings:{autoTranscode:true,maxResolution:'2160p'},
        getHevcCapability:()=> 'reported_supported', overlay:el, controlsOverlay:el, loadingSpinner:el,
        finishBrowserPlayback(){}, updateQualityMenu(){}, updateQualityBadge(){},
        stopArchiveSession:async()=>events.push('archive released'),
        stopTranscodeSession:async()=>events.push('transcode released'),
        stop:()=>events.push('old media stopped'),
        timeshiftControls:{
            stopForHandoff:async()=>events.push('DVR released'),
            render(){}, client:{},
            start:async (_c,onFatal,options)=>{p.fatal=onFatal;events.push('capture '+options.profile);return '/dvr/playlist';}
        },
        requestPlaybackResource:async()=>{events.push('probe completed');return {ok:true,json:async()=>info};},
        updateTranscodeStatus(){}, updateNowPlaying(){}, showNowPlayingOverlay(){},fetchEpgData(){},
        getCaptionTracks:()=>({setProbe(){}}),
        playHls: (u, options)=>events.push(options.timeshift?'DVR playing':'ordinary playing'),
        showError:message=>events.push(message)
    });
    return p;
}
async function main(){
    const p=player();p.playbackQuality='auto';
    assert.equal(p.selectDvrProfile(hevc,2160),'hevc-fmp4');
    assert.equal(p.selectDvrProfile(hevc,1080),null);
    assert.equal(p.selectDvrProfile(hd,2160),'compatible');
    assert.equal(p.selectDvrProfile({...hd,height:0},2160),null);
    p.getHevcCapability=()=> 'not_confirmed';
    assert.equal(p.selectDvrProfile(hevc,2160),null,'Never silently downscale unsupported 4K');
    assert.equal(p.selectDvrProfile({...hevc,width:1920,height:1080},2160),'compatible');
    p.settings.forceVideoTranscode=true;
    assert.equal(p.selectDvrProfile(hd,2160),null);

    const normal=player();
    await normal.play(channel,url);
    assert.deepEqual(normal.events,['DVR released','archive released','transcode released','old media stopped','probe completed','capture hevc-fmp4','DVR playing']);
    const compat=player(hd);
    await compat.play(channel,url);
    assert.ok(compat.events.includes('capture compatible'));

    const pending=player();
    let release;
    pending.timeshiftControls.stopForHandoff=()=>new Promise(resolve=>{release=resolve;});
    const switching=pending.play(channel,url);
    await tick();
    assert.deepEqual(pending.events,[],'No provider operation before old DVR release acknowledgement');
    release();
    await switching;
    assert.ok(pending.events.includes('DVR playing'));

    const refused=player();
    refused.timeshiftControls.stopForHandoff=async()=>{throw new Error('not released');};
    await refused.play(channel,url);
    assert.equal(refused.events.length,1);
    assert.match(refused.events[0],/release could not be confirmed/);

    const failed=player();
    failed.timeshiftControls.start=async()=>{throw new Error('attach outcome unknown');};
    await failed.play(channel,url);
    assert.ok(failed.events.some(e=>/release could not be confirmed/.test(e)));
    assert.ok(!failed.events.includes('ordinary playing'));

    const safe=player();
    // A confirmed warmup failure may take the existing direct HEVC path.
    safe.timeshiftControls.start=async()=>{safe.events.push('capture released');return null;};
    await safe.play(channel,url);
    assert.ok(safe.events.includes('ordinary playing'));
    assert.ok(safe.events.indexOf('capture released')<safe.events.indexOf('ordinary playing'));
    const fatal=player();
    await fatal.play(channel,url);
    let retry;
    fatal.play=async (_c,_u,options)=>{retry=options;};
    fatal.fatal();fatal.fatal();
    assert.equal(retry.timeshift,false);
    assert.equal(retry.qualitySourceInfo.video,'hevc');
    console.log('Automatic DVR profile, fallback and handoff regressions passed.');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
