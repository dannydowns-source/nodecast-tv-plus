'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Multiview, MultiviewSession, admission, key, createTileWatchdog } = require('../public/js/components/Multiview');

const channel = (sourceId, streamId) => ({ sourceId, streamId, name: 'Channel ' + streamId });
const account = (maxConnections, activeConnections) => ({ active: true, authorized: true, maxConnections, activeConnections });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

async function run() {
    let scheduled=0,cancelled=0,failed=0,fire;
    const watchdog=createTileWatchdog(()=>failed++,fn=>{scheduled++;fire=fn;return 0;},()=>cancelled++);
    watchdog.arm();watchdog.arm();assert.equal(scheduled,1);
    watchdog.clear();watchdog.clear();assert.equal(cancelled,1);
    watchdog.arm();fire();assert.equal(failed,1);
    watchdog.arm();assert.equal(scheduled,3);watchdog.clear();
    const queued=[];let silentFailures=0;
    const silent=createTileWatchdog(()=>silentFailures++,fn=>{queued.push(fn);return queued.length-1;},()=>{});
    silent.arm();silent.progress();queued[0]();assert.equal(silentFailures,0);
    silent.arm();assert.equal(queued.length,2);
    queued[1]();queued[1]();assert.equal(silentFailures,1);
    silent.arm();silent.clear();queued[2]();assert.equal(silentFailures,1);


    assert.match(admission(null, 1, 0), /unknown/);
    assert.equal(admission(null, 1, 2), null);
    assert.match(admission(account(1, 0), 1, 4), /limit/);
    assert.match(admission(account(4, 4), 1, 4), /limit/);
    assert.match(admission({ ...account(4, 0), expired: true }, 1, 4), /not active/);
    assert.match(admission(account(2, null), 2, 4), /limit/);
    assert.match(admission(account(0, 0), 1), /unknown/);
    assert.equal(admission(account(4, 1), 1), null);
    let primary = channel(1, 1), capacity = account(4, 1), calls = 0, disposed = 0;
    const session = new MultiviewSession({
        primary: () => primary,
        checkAccount: async () => capacity,
        resolve: async () => { calls++; return 'https://example.invalid/live.m3u8'; },
        create: (channel, url) => ({ channel, url, dispose: () => { disposed++; } })
    });
    const second = await session.add(channel(1, 2));
    assert.equal(session.tiles.size, 1, 'Dual playback starts exactly one secondary.');
    await assert.rejects(session.add(channel(1, 2)), /already playing/);
    await assert.rejects(session.add(channel(1, 1)), /already playing/);
    await session.add(channel(1, 3));
    await session.add(channel(1, 4));
    assert.equal(session.tiles.size, 3, 'Quad playback allows at most three secondaries.');
    await assert.rejects(session.add(channel(2, 5)), /four channels/);
    assert.equal(calls, 3, 'Rejected channels never resolve a stream URL.');
    session.remove(second);
    session.remove(second);
    assert.equal(disposed, 1);
    session.close();
    assert.equal(disposed, 3);
    assert.equal(session.tiles.size, 0);

    // Provider status may be delayed; the already-active external stream is
    // reserved even when the next status has not caught up with our own tiles.
    capacity = account(3, 2);
    await session.add(channel(1, 2));
    await assert.rejects(session.add(channel(1, 3)), /connection limit/i);
    session.close();
    capacity = account(1, 0);
    await assert.rejects(session.add(channel(1, 2), 4), /connection limit/i);
    // Separate provider has no primary use; allow only its reported capacity.
    await session.add(channel(2, 2));
    await assert.rejects(session.add(channel(2, 3)), /connection limit/i);
    session.close();
    capacity = null;
    await assert.rejects(session.add(channel(1, 5)), /unknown/);
    await session.add(channel(1, 5), 2);
    await assert.rejects(session.add(channel(1, 6), 2), /limit/);
    session.close();

    // Concurrent opening, navigation and cancellation cannot leak a stream.
    const gate = deferred();
    session.checkAccount = () => gate.promise;
    const opening = session.add(channel(1, 2));
    await assert.rejects(session.add(channel(1, 3)), /opening/);
    session.close();
    gate.resolve(account(4, 1));
    assert.equal(await opening, null);
    assert.equal(session.tiles.size, 0);
    assert.equal(session.pending, false);

    const resolving = deferred();
    session.checkAccount = async () => account(4, 1);
    session.resolve = () => resolving.promise;
    const late = session.add(channel(1, 2));
    await Promise.resolve();
    primary = channel(1, 7);
    resolving.resolve('https://example.invalid/live.m3u8');
    assert.equal(await late, null, 'A replaced primary cannot admit a late secondary.');
    assert.equal(session.tiles.size, 0);
    primary = null;
    await assert.rejects(session.add(channel(1, 9)), /ordinary live/);

    // Exercise real tile creation, not only admission. A fake HLS emitter
    // models manifest, fatal errors, disposal, and independent audio.
    const { EventEmitter } = require('node:events');
    class Element extends EventTarget {
        constructor(tag) {
            super(); this.tagName = tag; this.children = []; this.attributes = {};
            this.volume = .6; this.muted = false; this.currentTime = 0; this.isConnected = true;
        }
        append(...children) { this.children.push(...children); }
        replaceChildren(...children) {
            for (const child of this.children) child.isConnected = false;
            this.children = children;
        }
        showModal() { this.open = true; }
        close() { this.open = false; }
        focus() { this.focused = true; }
        setAttribute(name, value) { this.attributes[name] = value; }
        removeAttribute(name) { delete this[name]; }
        remove() { this.removed = true; }
        play() { this.played = true; return Promise.resolve(); }
        pause() { this.paused = true; }
        load() { this.loaded = true; }
        requestFullscreen() { this.fullscreen = true; return Promise.resolve(); }
    }
    const hlsInstances = [];
    global.Hls = class extends EventEmitter {
        static Events = { MANIFEST_PARSED: 'manifest', ERROR: 'error' };
        static isSupported() { return true; }
        constructor(config) { super(); this.config = config; hlsInstances.push(this); }
        attachMedia(video) { this.video = video; }
        loadSource(url) { this.url = url; }
        destroy() { this.destroyed = true; }
    };
    const mainAudioButton = new Element('button');
    global.document = { createElement: tag => new Element(tag), getElementById: () => mainAudioButton };
    const controller = Object.create(Multiview.prototype);
    controller.section = new Element('section');
    controller.main = new Element('video');
    controller.status = new Element('span');
    controller.audio = null;
    // Regression: automatic DVR must not hide the picker. Catalogue browsing
    // and selection must neither resolve a stream nor release the main DVR.
    const picker = Object.create(Multiview.prototype);
    const live = channel(1, 1);
    const source = { id: 1, name: 'Test source', enabled: true, type: 'xtream' };
    const dvr = {};
    let accountChecks = 0, resolutions = 0, created = 0, preflights = 0;
    let preflight = async pair => { preflights++; assert.deepEqual(pair, [{sourceId:1,itemId:'1'},{sourceId:1,itemId:'2'}]); return {supported:false,reason:'provider_verification_required'}; };
    picker.app = {
        currentPage: 'live',
        player: { currentChannel: live, timeshiftControls: { client: dvr } },
        channelList: { sources: [source], _mapBoundedChannel: item => item }
    };
    picker.main = { readyState: 3, ended: false };
    picker.searchGeneration = 0;
    for (const field of ['status', 'source', 'limit', 'query', 'dialog', 'results', 'more', 'pickerStatus']) {
        picker[field] = new Element(field);
    }
    picker.session = new MultiviewSession({
        primary: () => picker.primary(),
        checkAccount: async () => { accountChecks++; return account(1, 0); },
        resolve: async () => { resolutions++; return 'https://example.invalid/live.m3u8'; },
        create: () => { created++; throw new Error('Unexpected secondary'); }
    });
    global.API = {
        sources: { isVisibleIn: () => true },
        proxy: { catalogue: { liveChannels: async (_source, { cursor }) => cursor
            ? { items: [channel(1, 3)] }
            : { items: [live, channel(1, 2)], hasMore: true, nextCursor: 'next' } } },
        burstSync: { preflight: pair => preflight(pair) }
    };
    let searchPending;
    picker.search = (...args) => searchPending = Multiview.prototype.search.call(picker, ...args);
    picker.openPicker();
    assert.equal(picker.dialog.open, true, 'Picker opens while automatic DVR is active.');
    await searchPending;
    assert.equal(picker.source.value, '1');
    assert.match(picker.pickerStatus.textContent, /Live DVR is active/);
    assert.equal(picker.results.children[0].disabled, true);
    const secondButton = picker.results.children[1];
    assert.equal(secondButton.disabled, false);
    await picker.search('next');
    await secondButton.onclick(); // Earlier page results remain selectable.
    assert.match(picker.pickerStatus.textContent, /BurstSync playback is not yet available/);
    assert.equal(picker.app.player.timeshiftControls.client, dvr);
    assert.equal(accountChecks, 0);
    assert.equal(resolutions, 0);
    assert.equal(created, 0);
    assert.equal(picker.primary(), null);
    assert.equal(preflights, 1);
    picker.app.player.timeshiftControls.client = null;
    assert.equal(picker.primary(), live);
    await secondButton.onclick();
    assert.equal(accountChecks, 1);
    assert.equal(resolutions, 0, 'One authorized connection still denies an ordinary secondary.');
    assert.equal(preflights, 2);
    assert.match(picker.pickerStatus.textContent, /Single connection limit reached/);
    assert.equal(created, 0);
    // DVR may become active after the picker loaded; admission still fails.
    picker.app.player.timeshiftControls.client = dvr;
    await secondButton.onclick();
    assert.equal(accountChecks, 1);
    assert.equal(resolutions, 0);
    assert.equal(preflights, 3);
    preflight=async()=>({supported:false,discovery:{mode:'passive',channels:[
        {archive:'advertised',localReplay:{state:'observed'}},{archive:'unknown',localReplay:{state:'not_observed'}}
    ]}});
    await secondButton.onclick();
    assert.match(picker.pickerStatus.textContent,/1\/2 channels advertise catch-up; 1\/2 have completed local replay/);
    assert.equal(picker.app.player.timeshiftControls.client,dvr);assert.equal(resolutions,0);
    // Even an erroneous positive preflight must not stop DVR or resolve media.
    preflight = async () => ({supported:true,sessionId:'untrusted'});
    await secondButton.onclick();
    assert.equal(resolutions,0);
    assert.equal(picker.app.player.timeshiftControls.client,dvr);
    // Only an explicit attempt offer opens the managed DVR panel. It still
    // waits for the real admission receipt before hiding the ordinary player.
    const transition={};
    let attempted=0,accepted=0,finished=0,callbacks;
    picker.primaryContainer=new Element('div');picker.primaryContainer.style={display:''};
    picker.section=new Element('section');
    picker.app.player.beginBurstSyncTransition=()=>transition;
    picker.app.player.acceptBurstSyncHandoff=value=>{assert.equal(value,transition);accepted++;return true;};
    picker.app.player.finishBurstSyncTransition=async(value,result,options)=>{
        assert.equal(value,transition);assert.equal(options.resume,true);finished++;return result.canResumeSingle===true;
    };
    global.NodeCastUrl={resolve:url=>url};
    global.window={Hls:global.Hls,BurstSyncPanel:class{
        constructor(options){callbacks=options;}
        async open(pair,options){
            attempted++;assert.equal(options.requireDvrHandoff,true);assert.equal(pair[1].itemId,'2');
            assert.equal(picker.primaryContainer.style.display,'');
            callbacks.onAdmission({supported:true,dvrState:'released'});
            return {supported:true,dvrState:'released'};
        }
        async dispose(){callbacks.onEnd({dvrState:'released',canResumeSingle:true});}
    }};
    preflight=async()=>({supported:false,canAttempt:true});
    await secondButton.onclick();
    assert.equal(attempted,1);assert.equal(accepted,1);assert.equal(picker.primaryContainer.style.display,'none');
    callbacks.onEnd({dvrState:'released',canResumeSingle:false,canRetryRelease:true});
    await Promise.resolve();await Promise.resolve();
    assert.equal(finished,1);assert.ok(picker.burstSyncOperation);assert.equal(picker.primaryContainer.style.display,'none');
    callbacks.onEnd({dvrState:'released',canResumeSingle:true});
    await Promise.resolve();await Promise.resolve();
    assert.equal(finished,2);assert.equal(picker.primaryContainer.style.display,'');
    assert.equal(picker.burstSyncOperation,null);
    delete global.window;delete global.NodeCastUrl;
    picker.openPicker();await searchPending;
    const nextButton=picker.results.children[1];
    // Ignore a result if the dialog was closed during the request.
    const latePreflight=deferred();preflight=()=>latePreflight.promise;
    const click=nextButton.onclick();picker.dialog.close();
    picker.pickerStatus.textContent='Closed';
    latePreflight.resolve({supported:false,reason:'channel_pair_unavailable'});await click;
    assert.equal(picker.pickerStatus.textContent,'Closed');
    picker.app.player.archiveClient = {};
    picker.openPicker();
    assert.equal(picker.dialog.open, false, 'Archive playback is not live.');
    picker.app.player.archiveClient = null;
    picker.app.currentPage = 'movies';
    picker.openPicker();
    assert.equal(picker.dialog.open, false, 'Non-live pages cannot open the picker.');
    delete global.API;

    const primaryRecord = channel(1, 1);
    controller.session = new MultiviewSession({
        primary: () => primaryRecord, checkAccount: async () => account(4, 1),
        resolve: async () => 'https://example.invalid/live.m3u8',
        create: (record, url) => controller.createTile(record, url)
    });
    const one = await controller.session.add(channel(1, 2));
    const two = await controller.session.add(channel(1, 3));
    assert.equal(hlsInstances.length, 2);
    assert.equal(hlsInstances[0].config.capLevelToPlayerSize, true);
    assert.equal(hlsInstances[0].config.maxBufferLength, 12);
    assert.equal(one.video.muted, true);
    assert.equal(two.video.muted, true);
    hlsInstances[0].emit('manifest');
    await Promise.resolve();
    assert.equal(one.video.played, true);
    controller.selectAudio(one);
    assert.equal(controller.main.muted, true);
    assert.equal(one.video.muted, false);
    assert.equal(two.video.muted, true);
    controller.selectAudio(two);
    assert.equal(one.video.muted, true);
    assert.equal(two.video.muted, false);
    await two.box.children[3].children[1].onclick();
    assert.equal(two.box.fullscreen, true);
    hlsInstances[1].emit('error', null, { fatal: true });
    assert.equal(controller.session.tiles.has(key(two.channel)), false);
    assert.equal(hlsInstances[1].destroyed, true);
    assert.equal(two.video.paused, true);
    assert.equal(controller.main.muted, false, 'Main audio is restored after selected secondary fails.');
    controller.session.close();
    assert.equal(hlsInstances[0].destroyed, true);
    assert.equal(one.box.removed, true);
    assert.equal(controller.main.paused, undefined, 'Secondary cleanup never pauses the primary.');
    delete global.Hls;
    delete global.document;

    // Android TV Back exits the secondary fullscreen without navigating
    // the entire live page; D-pad selection remains scoped to that tile.
    const { handle } = require('../public/js/components/RemoteNavigation');
    let exited = 0, prevented = false;
    handle({ key: 'BrowserBack', preventDefault() { prevented = true; } }, {
        activeElement: null, querySelector: () => null,
        fullscreenElement: { classList: { contains: name => name === 'multiview-tile' } },
        exitFullscreen: () => { exited++; }
    });
    assert.equal(exited, 1); assert.equal(prevented, true);
    const first = { disabled: false, tabIndex: 0, getAttribute: () => null, closest: () => null,
        getClientRects: () => [1], getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }) };
    let focused = 0;
    const next = { ...first, getBoundingClientRect: () => ({ left: 20, top: 0, width: 10, height: 10 }),
        focus: () => { focused++; }, scrollIntoView() {} };
    global.getComputedStyle = () => ({ visibility: 'visible' });
    handle({ key: 'ArrowRight', preventDefault() {} }, {
        activeElement: first, querySelector: () => null,
        fullscreenElement: { classList: { contains: () => true }, querySelectorAll: () => [first, next] },
        querySelectorAll: () => { throw new Error('Remote focus escaped fullscreen'); }
    });
    assert.equal(focused, 1);
    delete global.getComputedStyle;

    const html = fs.readFileSync(require.resolve('../public/index.html'), 'utf8');
    for (const id of ['multiview-open', 'multiview-picker', 'multiview-add', 'multiview-main-audio', 'multiview-close', 'multiview-source', 'multiview-limit']) {
        assert.equal((html.match(new RegExp('id="' + id + '"', 'g')) || []).length, 1);
    }
    assert.match(html, /Multiview\.js\?v=6/, 'Updated player code is cache-busted.');
    assert.match(html, /id="btn-pip"/, 'Existing native PiP stays available.');
    console.log('Multiview DVR picker, dual/quad admission, duplicate/limit protection, cancellation, cleanup, independent HLS/audio/fullscreen and existing PiP tests passed.');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
