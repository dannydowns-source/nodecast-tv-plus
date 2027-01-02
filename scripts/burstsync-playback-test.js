'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {ConnectionGuard}=require('../server/services/burstSyncCore');
const {BurstSyncStore}=require('../server/services/burstSyncStore');
const {BurstSyncSession}=require('../server/services/burstSyncSession');
const {BurstSyncPlayback}=require('../server/services/burstSyncPlayback');
const {BurstSyncPresentation,applyPresentationPlan}=require('../server/services/burstSyncPresentation');
const A='b'.repeat(64),B='c'.repeat(64),ACCOUNT='a'.repeat(64),NOW=1700000000000,START=NOW-60000;
function evidence(now=NOW){return {authorized:true,replayAuthorized:true,accountKey:ACCOUNT,accountLimit:1,
    externalConnections:0,existingInputClosed:true,globalExclusivityVerified:true,timestamped:true,exactRange:true,
    independentRanges:true,retentionMs:7200000,availableDelayMs:4000,switchMs:250,
    observations:[A,B].flatMap(channelKey=>Array.from({length:3},(_,i)=>({
        channelKey,at:now-i*1000,startMs:now-60000+i*12000,endMs:now-48000+i*12000,mediaMs:12000,elapsedMs:3000,exactRangeConfirmed:true,releaseConfirmed:true
    })))};}
async function fixture(t,override={},sessionOptions={}){
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'burstsync-controller-'));
    const store=await BurstSyncStore.create({root,channelKeys:[A,B],probe:()=>true});
    const guard=new ConnectionGuard();
    let active=0,peak=0;
    const session=new BurstSyncSession({guard,evidence:evidence(),channelKeys:[A,B],initialPlayheadMs:START,now:NOW,...sessionOptions,
        adapter:{stillAuthorized:()=>true,async capture(r){
            active++;peak=Math.max(peak,active);let receipts=[];
            for(let at=r.startMs;at<r.endMs;at+=4000)receipts.push(await store.commitSegment({
                channelKey:r.channelKey,startMs:at,endMs:Math.min(at+4000,r.endMs),
                absoluteTimeVerified:true,media:Buffer.alloc(400,r.channelKey===A?1:2)
            }));
            return receipts;
        },confirmClosed:()=>{active--;return active===0;},
        validateStoredRange:(receipts,r)=>store.validateStoredRange(receipts,r),...override}});
    const playback=await BurstSyncPlayback.create({session,store,targetDurationSeconds:4});
    t.after(async()=>{await playback.stop();await store.close();await fs.rm(root,{recursive:true,force:true});});
    return {playback,guard,store,session,peak:()=>peak};
}
async function prefill(p){
    let r;
    for(let i=0;i<8;i++){r=await p.tick(NOW+i*1000);if(r.state==='ready')break;}
    assert.equal(r.state,'ready');return r;
}
test('SmartStart requires both verified local manifests and player readiness; audio and pause are independent',async t=>{
    const {playback:p,guard,peak}=await fixture(t);
    await assert.rejects(p.start([A,B]),{code:'dual_not_ready'});
    const ready=await prefill(p);
    assert.ok(ready.tiles.every(t=>t.bufferedMs>=24000));
    assert.equal(peak(),1);
    assert.throws(()=>guard.beginOrdinary(),{code:'connection_busy'});
    await assert.rejects(p.start([A,A]),{code:'dual_not_ready'});
    assert.equal((await p.start([A,B])).state,'playing');
    const id=p.manifest(A).match(/([a-f0-9-]{36})\.ts/)[1];
    assert.deepEqual(await p.readSegment(A,id),Buffer.alloc(400,1));
    await assert.rejects(p.readSegment(B,id),{code:'segment_not_found'});
    await p.selectAudio(B);
    assert.deepEqual(p.report().tiles.map(t=>t.muted),[true,false]);
    await p.setPaused(B,true);
    await p.observePosition(A,START+4000);
    await assert.rejects(p.observePosition(B,START+4000),{code:'invalid_playback_position'});
    await assert.rejects(p.observePosition(A,START+123456),{code:'invalid_playback_position'});
    await p.setPaused(B,false);
    await p.observePosition(B,START+4000);
    assert.equal((await p.tick(NOW+10000)).state,'playing');
    assert.equal((await p.stop()).canResumeSingle,true);
    assert.throws(()=>p.manifest(A),{code:'playback_stopped'});
});
test('session remains quarantined on uncertain close; trusted recovery confirms exact original operation',async t=>{
    let release=false,original;
    const {playback:p,guard}=await fixture(t,{confirmClosed:({operationId})=>{
        original??=operationId;assert.equal(operationId,original);return release;
    }});
    const status=await p.tick(NOW);
    assert.equal(status.canResumeSingle,false);
    assert.equal(guard.status(ACCOUNT).state,'quarantined');
    assert.equal((await p.recoverClosure()).canResumeSingle,false);
    release=true;
    assert.equal((await p.recoverClosure()).canResumeSingle,true);
    assert.equal(guard.status(ACCOUNT).state,'idle');
});
function observations(now,extra={}){
    return {now,mainKey:A,audioKey:A,tiles:[
        {channelKey:A,positionMs:START+10000,bufferedMs:40000,observedAtMs:now,paused:false,ready:true,pitchSupported:true},
        {channelKey:B,positionMs:START,bufferedMs:40000,observedAtMs:now,paused:false,ready:true,pitchSupported:true,...extra}
    ]};
}
test('DriftControl ramps only lagging PiP, caps speed and immediately resets on threatened buffers',()=>{
    const c=new BurstSyncPresentation();
    assert.equal(c.update(observations(NOW)).tiles[1].rate,1);
    for(let i=1;i<=8;i++){
        const plan=c.update(observations(NOW+i*1000));
        assert.equal(plan.tiles[0].rate,1);
        assert.ok(plan.tiles[1].rate<=1.20);
        assert.ok(Math.abs(plan.tiles[1].rate-Math.min(1.2,1+i*.04))<1e-8);
    }
    assert.equal(c.update(observations(NOW+9000,{bufferedMs:8000})).tiles[1].rate,1);
    assert.equal(c.update(observations(NOW+10000,{pitchSupported:false})).tiles[1].rate,1);
    assert.equal(c.update(observations(NOW+11000,{observedAtMs:NOW})).reason,'stale_feedback');
    assert.equal(c.update(observations(NOW+12000,{positionMs:START+12000})).tiles[1].rate,1);
});
test('FocusSync switches mute-first and sets pitch before speed; no pitch support means no acceleration',()=>{
    const writes=[];
    const make=(id,pitch=true)=>{
        let muted=false,rate=1,preserve=false;
        const player={get muted(){return muted;},set muted(v){writes.push([id,'muted',v]);muted=v;},
            get playbackRate(){return rate;},set playbackRate(v){writes.push([id,'rate',v]);rate=v;}};
        if(pitch)Object.defineProperty(player,'preservesPitch',{get:()=>preserve,set:v=>{writes.push([id,'pitch',v]);preserve=v;}});
        return player;
    };
    const players={[A]:make(A),[B]:make(B)};
    const plan={tiles:[{channelKey:A,rate:1,muted:true},{channelKey:B,rate:1.2,muted:false}]};
    assert.equal(applyPresentationPlan(plan,players),true);
    assert.deepEqual(writes.slice(0,2),[[A,'muted',true],[B,'muted',true]]);
    assert.ok(writes.findIndex(x=>x[0]===B&&x[1]==='pitch')<writes.findIndex(x=>x[0]===B&&x[1]==='rate'));
    assert.equal(players[B].muted,false);assert.equal(players[A].muted,true);
    players[B]=make(B,false);
    assert.equal(applyPresentationPlan(plan,players),true);assert.equal(players[B].playbackRate,1);
});

test('four-minute simulated coordinated playback replenishes both real disk windows without skipped intervals',async t=>{
    const {playback:p,store,peak}=await fixture(t);
    await prefill(p);await p.start([A,B]);
    let position=START;
    for(let i=1;i<=120;i++){
        position+=2000;
        for(const key of [A,B])await p.observePosition(key,position);
        const r=await p.tick(NOW+10000+i*2000);
        assert.equal(r.state,'playing');
        assert.ok(r.tiles.every(x=>x.positionMs===position&&x.bufferedMs>=8000));
    }
    assert.equal(peak(),1);
    assert.ok(store.stats().segments<40);
    assert.equal((await p.stop()).canResumeSingle,true);
});
test('owner-scoped local HTTP media permits only registered owner and correct tile receipts',async t=>{
    const http=require('node:http');
    const {once}=require('node:events');
    const {BurstSyncLocalMedia}=require('../server/services/burstSyncLocalMedia');
    const {playback:p}=await fixture(t);
    const media=new BurstSyncLocalMedia(),id=media.register(7,p);
    assert.throws(()=>media.register(8,p));
    const server=http.createServer((req,res)=>{
        // Synthetic auth harness only; production must use existing auth.
        const owner=req.headers.authorization==='Bearer test-owner-7'?7:8;
        const [,,session,tile,filename]=req.url.split('/');
        void media.serve(res,{owner,id:session,tile,filename});
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
    const base='http://127.0.0.1:'+server.address().port+'/local/'+id;
    const get=(suffix,owner=true)=>fetch(base+suffix,{headers:{Authorization:owner?'Bearer test-owner-7':'Bearer wrong'}});
    assert.equal((await get('/0/index.m3u8')).status,503);
    await prefill(p);
    const playlist=await get('/0/index.m3u8');
    assert.equal(playlist.status,200);
    assert.equal(playlist.headers.get('cache-control'),'no-store');
    const text=await playlist.text(),file=text.match(/([a-f0-9-]{36}\.ts)/)[1];
    assert.doesNotMatch(text,/https?:/);
    const segment=await get('/0/'+file);
    assert.deepEqual(Buffer.from(await segment.arrayBuffer()),Buffer.alloc(400,1));
    assert.equal((await get('/1/'+file)).status,404);
    assert.equal((await get('/0/'+file,false)).status,404);
    assert.equal((await get('/0/index.m3u8',false)).status,404);
    assert.equal((await get('/2/index.m3u8')).status,404);
    assert.equal(media.status(7,id).tiles.length,2);
    assert.throws(()=>media.status(8,id),{statusCode:404});
    assert.equal((await media.stop(7,id)).canResumeSingle,true);
    assert.equal((await get('/0/'+file)).status,404);
});

test('layout presets and main/audio selection never reorder local tile identities or acquire another upstream slot',async t=>{
    const {playback:p,guard,peak}=await fixture(t);
    await prefill(p);await p.start([A,B]);
    const original=p.preset();
    assert.deepEqual(original,{layout:'pip',mainTile:0,audioTile:0});
    await p.setLayout('side-by-side');
    await p.selectMain(B);
    assert.deepEqual(p.preset(),{layout:'side-by-side',mainTile:1,audioTile:1});
    assert.deepEqual(p.report().tiles.map(t=>t.channelKey),[A,B]);
    await p.selectAudio(A);
    assert.deepEqual(p.preset(),{layout:'side-by-side',mainTile:1,audioTile:0});
    await p.applyPreset(original);
    assert.deepEqual(p.preset(),original);
    await assert.rejects(p.applyPreset({layout:'pip',mainTile:2,audioTile:0}),{code:'invalid_layout_preset'});
    assert.throws(()=>guard.beginOrdinary(),{code:'connection_busy'});
    assert.equal(peak(),1);
});

test('local clip admission is owner-scoped, single-flight and stop awaits accepted local export',async t=>{
    const {BurstSyncLocalMedia}=require('../server/services/burstSyncLocalMedia');
    const {playback:p}=await fixture(t);
    const media=new BurstSyncLocalMedia();
    let release,entered,cleaned=false;
    const wait=new Promise(resolve=>{release=resolve;});
    const started=new Promise(resolve=>{entered=resolve;});
    const id=media.register(7,p,{record:async request=>{
        assert.deepEqual(request,{channelKey:A,positionMs:START+8000,durationMs:30000});
        entered();await wait;return {id:'fixture-recording',state:'completed',durationSeconds:8};
    },onTerminal:async()=>{cleaned=true;}});
    await prefill(p);await media.start(7,id,['0','1']);await media.position(7,id,'0',START+8000);
    assert.throws(()=>media.record(8,id,'0',30000),{statusCode:404});
    assert.throws(()=>media.record(7,id,'0',120001),{statusCode:400});
    const record=media.record(7,id,'0',30000);await started;
    assert.equal(media.status(7,id).canRecord,false);
    assert.throws(()=>media.record(7,id,'1',30000),{statusCode:400});
    let stopped=false;
    const stop=media.stop(7,id).then(s=>{stopped=true;return s;});
    await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(stopped,false);assert.equal(cleaned,false);
    release();assert.equal((await record).state,'completed');
    assert.equal((await stop).canResumeSingle,true);assert.equal(cleaned,true);
    assert.equal((await media.stop(7,id)).canResumeSingle,true);
    assert.throws(()=>media.stop(8,id),{statusCode:404});
});

test('extended virtual dual playback renews trusted capability from actual bounded disk receipts with one upstream slot', {timeout:240000},async t=>{
    const hours=Number(process.env.BURSTSYNC_EXTENDED_VIRTUAL_HOURS||2);
    assert.ok(hours>=0.5&&hours<=24);
    let renewals=0;
    const {playback:p,session,store,peak}=await fixture(t,{},{
        renewContract:async()=>{renewals++;return {...evidence(),channelKeys:[A,B]};}
    });
    const originalExpiry=session.report().evidenceExpiresAt;
    await prefill(p);await p.start([A,B]);
    let position=START;
    for(let i=1;i<=hours*1800;i++){
        position+=2000;
        await p.observePositions([{channelKey:A,positionMs:position},{channelKey:B,positionMs:position}]);
        const r=await p.tick(NOW+10000+i*2000);
        assert.equal(r.state,'playing',JSON.stringify({i,r}));
        assert.ok(r.tiles.every(x=>x.positionMs===position&&x.bufferedMs>=8000));
    }
    assert.ok(renewals>=Math.floor(hours*4));assert.ok(session.report().evidenceExpiresAt>originalExpiry+hours*3600000-900000);
    assert.equal(peak(),1);assert.ok(store.stats().segments<40);
    assert.equal((await p.stop()).canResumeSingle,true);
});
test('a changed provider contract at renewal stops without continuing on stale evidence', {timeout:15000},async t=>{
    let renewals=0;
    const {playback:p,peak}=await fixture(t,{},{
        renewContract:async()=>{renewals++;return {...evidence(),channelKeys:[A,B],externalConnections:1};}
    });
    await prefill(p);await p.start([A,B]);let position=START,r;
    for(let i=1;i<=400;i++){
        position+=2000;await p.observePositions([{channelKey:A,positionMs:position},{channelKey:B,positionMs:position}]);
        r=await p.tick(NOW+10000+i*2000);
        if(r.state!=='playing')break;
    }
    assert.equal(renewals,1);assert.equal(r.state,'stopped');assert.equal(r.reason,'capability_changed');
    assert.equal(r.canResumeSingle,true);assert.equal(peak(),1);
});

test('owner stop and expiry sweep safely retry the original quarantined operation',async t=>{
    const {BurstSyncLocalMedia}=require('../server/services/burstSyncLocalMedia');
    let release=false,original,checks=0,now=NOW,cleaned=0;
    const {playback:p,guard}=await fixture(t,{confirmClosed:({operationId})=>{
        original??=operationId;assert.equal(operationId,original);checks++;return release;
    }});
    const media=new BurstSyncLocalMedia({clock:()=>now});
    const id=media.register(7,p,{onTerminal:async()=>{cleaned++;}});
    await p.tick(NOW);
    assert.equal(guard.status(ACCOUNT).state,'quarantined');
    assert.equal((await media.stop(7,id)).canResumeSingle,false);
    assert.throws(()=>media.stop(8,id),{statusCode:404});
    assert.equal((await media.stop(7,id)).canResumeSingle,false);
    const count=checks;
    assert.equal((await media.stop(7,id)).canResumeSingle,false);
    assert.equal(checks,count,'retry throttled');
    assert.throws(()=>guard.beginOrdinary(),{code:'connection_busy'});
    now+=5000;release=true;
    await media.sweepExpired();
    assert.equal(cleaned,1);
    assert.equal((await media.stop(7,id)).canResumeSingle,true);
    assert.throws(()=>media.stop(8,id),{statusCode:404});
    assert.equal(guard.status(ACCOUNT).state,'idle');
});
