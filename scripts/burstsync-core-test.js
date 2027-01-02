'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assessCapability, ConnectionGuard, TimestampInventory, planBurst, driftRate } =
    require('../server/services/burstSyncCore');
const ACCOUNT = 'a'.repeat(64), A = 'b'.repeat(64), B = 'c'.repeat(64);
const NOW = 1700000000000;
function evidence(now = NOW, overrides = {}) {
    return { authorized: true, replayAuthorized: true, accountKey: ACCOUNT, accountLimit: 1,
        externalConnections: 0, existingInputClosed: true, globalExclusivityVerified:true, timestamped: true,
        exactRange: true, independentRanges: true, retentionMs: 7200000,
        availableDelayMs: 4000, switchMs: 250,
        observations: [A, B].flatMap(channelKey => Array.from({length:3}, (_, i) => ({
            channelKey, at: now-i*1000, startMs:now-60000+i*12000,endMs:now-48000+i*12000,mediaMs: 12000, elapsedMs: 3000,
            exactRangeConfirmed: true, releaseConfirmed: true
        }))), ...overrides };
}
function pair(playheadMs = NOW-60000) {
    return [A,B].map(key => ({ key, playheadMs, inventory: new TimestampInventory() }));
}
function verified(inventory, startMs, endMs) { inventory.add({startMs,endMs,verified:true}); }

test('CapabilityIQ admits only both channels with fresh measured replay capacity and exclusive account', () => {
    const cap = assessCapability(evidence(), NOW);
    assert.equal(cap.supported, true);
    assert.equal(cap.mode, 'delayed-dual');
    for (const bad of [
        {}, evidence(NOW,{replayAuthorized:false}), evidence(NOW,{externalConnections:1}),
        evidence(NOW,{existingInputClosed:false}), evidence(NOW,{globalExclusivityVerified:false}), evidence(NOW,{exactRange:false}),
        evidence(NOW,{accountLimit:0}), evidence(NOW,{retentionMs:14400000,availableDelayMs:7200000}), evidence(NOW-1000000),
        evidence(NOW,{observations:evidence().observations.filter(o=>o.channelKey===A)}),
        evidence(NOW,{observations:evidence().observations.map(o=>({...o,startMs:NOW-60000,endMs:NOW-48000}))}),
        evidence(NOW,{observations:evidence().observations.map(o=>({...o, elapsedMs:8000}))}),
        evidence(NOW,{observations:evidence().observations.map(o=>({...o, releaseConfirmed:false}))}),
        evidence(NOW,{switchMs:6000})
    ]) assert.equal(assessCapability(bad,NOW).supported,false);
});

test('connection guard reserves before capture and stays locked throughout close', async () => {
    const guard = new ConnectionGuard();
    let captureDone, closeDone, closing;
    const captured = new Promise(r=>captureDone=r);
    const closed = new Promise(r=>closeDone=r);
    const startedClosing = new Promise(r=>closing=r);
    const token=guard.reserveSession(ACCOUNT);
    const first = guard.run(ACCOUNT, {
        sessionToken:token,
        capture:()=>captured, confirmClosed:()=>{ closing(); return closed; }
    });
    const reject = () => assert.rejects(guard.run(ACCOUNT, {
        sessionToken:token,
        capture:()=>assert.fail('second capture opened'), confirmClosed:()=>true
    }), {code:'connection_busy'});
    await reject();
    captureDone('media'); await startedClosing;
    assert.equal(guard.status(ACCOUNT).state,'closing'); await reject();
    closeDone(true); assert.equal(await first,'media');
    assert.equal(guard.status(ACCOUNT).state,'idle');
    assert.ok(guard.releaseSession(ACCOUNT,token));
});

test('failed start, failed close and false recovery proof fail closed without opening another operation', async () => {
    const guard = new ConnectionGuard();
    const token=guard.reserveSession(ACCOUNT);
    await assert.rejects(guard.run(ACCOUNT, {
        sessionToken:token, capture:()=>{throw Error('uncertain open');}, confirmClosed:()=>{throw Error('uncertain close');}
    }), {code:'release_unconfirmed'});
    const slot = guard.status(ACCOUNT);
    assert.equal(slot.state,'quarantined');
    assert.equal(await guard.recover(ACCOUNT,'wrong',()=>true),false);
    assert.equal(await guard.recover(ACCOUNT,slot.operationId,()=>false),false);
    await assert.rejects(guard.run(ACCOUNT,{sessionToken:token,capture:()=>assert.fail(),confirmClosed:()=>true}),
        {code:'connection_busy'});
    assert.equal(await guard.recover(ACCOUNT,slot.operationId,()=>true),true);
    await assert.rejects(guard.run(ACCOUNT,{
        sessionToken:token, capture:()=>{throw Error('capture failed');},confirmClosed:()=>true
    }), /capture failed/);
    assert.equal(guard.status(ACCOUNT).state,'idle');
});

test('timestamp inventory merges overlaps but never invents missing media and bounds retention', () => {
    const inv = new TimestampInventory(60000);
    verified(inv,1000,5000); verified(inv,5001,9000);
    assert.equal(inv.contiguousMs(1000),4000);
    assert.deepEqual(inv.firstGap(1000,9000),{startMs:5000,endMs:5001});
    assert.throws(()=>inv.add({startMs:5000,endMs:5001,verified:false}),{code:'invalid_interval'});
    verified(inv,5000,5001);
    assert.equal(inv.contiguousMs(1000),8000);
    inv.evict(4000,6000);
    assert.deepEqual(inv.firstGap(1000,9000),{startMs:4000,endMs:6000});
    verified(inv,65000,70000);
    assert.equal(inv.contiguousMs(1000),0);
    assert.equal(inv.ranges[0].startMs,65000);
});

test('StreamPilot prioritizes exact gaps; fallback for unverified, expired and unrecoverable channels', () => {
    const capability=assessCapability(evidence(),NOW);
    const channels=pair();
    const t=channels[0].playheadMs;
    verified(channels[0].inventory,t,t+8000);
    verified(channels[0].inventory,t+12000,t+24000);
    verified(channels[1].inventory,t,t+24000);
    const p=planBurst({capability,channels,now:NOW});
    assert.equal(p.action,'capture');
    assert.equal(p.channelKey,A); assert.equal(p.startMs,t+8000); assert.equal(p.endMs,t+12000);
    assert.equal(planBurst({capability,channels,now:NOW,playing:true}).reason,'buffer_guard');
    assert.equal(planBurst({capability,channels,now:capability.expiresAt}).action,'single');
    assert.equal(planBurst({capability,channels:pair(NOW-7300000),now:NOW}).reason,'unrecoverable_gap');
    assert.equal(planBurst({capability,channels:[channels[0],channels[0]],now:NOW}).reason,'channel_unverified');
});

test('DriftControl stays at normal speed when buffer is threatened and caps acceleration', () => {
    assert.equal(driftRate({driftMs:2000,bufferMs:40000}),1);
    assert.equal(driftRate({driftMs:9000,bufferMs:8000}),1);
    assert.equal(driftRate({driftMs:9000,bufferMs:40000}),1.2);
    assert.ok(driftRate({driftMs:3500,bufferMs:40000})>1);
    assert.equal(driftRate({driftMs:Infinity,bufferMs:40000}),1);
});

test('24 simulated hours on a verified 4x exact replay provider: no gaps and bounded rolling timeline', () => {
    let now=NOW, cap=assessCapability(evidence(now),now);
    const channels=pair();
    let playing=false, operations=0, readyAt, simulatedMs=0;
    const end=NOW+24*60*60*1000;
    while (now<end) {
        if (now>=cap.expiresAt-60000) cap=assessCapability(evidence(now),now);
        const p=planBurst({capability:cap,channels,now,playing});
        assert.notEqual(p.action,'single',p.reason);
        if (p.action==='ready') { playing=true; readyAt=now; continue; }
        const elapsed=p.action==='capture'?p.estimatedMs:1000;
        if (playing) {
            for (const c of channels) {
                assert.ok(c.inventory.contiguousMs(c.playheadMs)>=elapsed,'buffer would underrun');
                c.playheadMs+=elapsed;
            }
            simulatedMs+=elapsed;
        }
        now+=elapsed;
        if (p.action==='capture') {
            const c=channels.find(c=>c.key===p.channelKey);
            verified(c.inventory,p.startMs,p.endMs); operations++;
            assert.ok(c.inventory.ranges.every(r=>r.endMs-r.startMs<=7200000));
        }
    }
    assert.ok(readyAt-NOW<30000); assert.ok(operations>10000);
    assert.ok(simulatedMs>=24*60*60*1000-30000);
});

const { BurstSyncSession } = require('../server/services/burstSyncSession');
function fakeAdapter(overrides={}) {
    return {stillAuthorized:()=>true, capture:request=>request,
        confirmClosed:()=>true,
        validateStoredRange:(delivery)=>({...delivery,verified:true}),
        ...overrides};
}
function newSession(guard,adapter=fakeAdapter()) {
    return new BurstSyncSession({guard,adapter,evidence:evidence(),channelKeys:[A,B],
        initialPlayheadMs:NOW-60000,now:NOW});
}

test('session reserves account for entire lifetime including idle gaps; readiness requires verified media in both buffers', async () => {
    const guard=new ConnectionGuard(), session=newSession(guard);
    assert.throws(()=>newSession(guard),{code:'connection_busy'});
    await assert.rejects(guard.run(ACCOUNT,{capture:()=>assert.fail(),confirmClosed:()=>true}),{code:'connection_busy'});
    let status;
    for(let n=0;n<6;n++) {
        status=await session.tick({now:NOW+n*4000});
        if(status.state==='ready') break;
    }
    assert.equal(status.state,'ready');
    assert.ok(status.buffers.every(b=>b.bufferedMs>=24000));
    assert.equal(guard.status(ACCOUNT).reserved,true);
    assert.equal(session.stop().canResumeSingle,true);
    assert.equal(guard.status(ACCOUNT).reserved,false);
});

test('invalid or partial media does not credit absent timestamps; partial range is repaired first', async () => {
    const guard=new ConnectionGuard();
    let requests=[];
    const session=newSession(guard,fakeAdapter({
        capture:request=>{requests.push(request);return request;},
        validateStoredRange:r=>({...r,endMs:r.startMs+4000,verified:true})
    }));
    const first=await session.tick({now:NOW});
    assert.equal(first.reason,'partial_range_stored');
    assert.equal(first.buffers.reduce((n,b)=>n+b.bufferedMs,0),4000);
    // B has less data and is scheduled next; then A resumes precisely.
    await session.tick({now:NOW+1000});
    await session.tick({now:NOW+2000});
    assert.equal(requests[2].channelKey,requests[0].channelKey);
    assert.equal(requests[2].startMs,requests[0].startMs+4000);
    session.stop();
    const bad=newSession(guard,fakeAdapter({validateStoredRange:r=>({...r,startMs:r.startMs+1,verified:true})}));
    const result=await bad.tick({now:NOW});
    assert.equal(result.reason,'media_range_unverified');
    assert.equal(result.canResumeSingle,true);
    assert.ok(result.buffers.every(b=>b.bufferedMs===0));
});

test('stop during active capture waits for close and refuses normal live after uncertain closure', async () => {
    const guard=new ConnectionGuard();
    let begin, finish;
    const started=new Promise(r=>begin=r), done=new Promise(r=>finish=r);
    const session=newSession(guard,fakeAdapter({
        capture:()=>{begin();return done;},confirmClosed:()=>false
    }));
    const pending=session.tick({now:NOW});
    await started;
    assert.equal(session.stop().canResumeSingle,false);
    finish({});
    assert.equal((await pending).canResumeSingle,false);
    const slot=guard.status(ACCOUNT);
    assert.equal(slot.state,'quarantined');
    assert.equal(slot.reserved,true);
    assert.equal(await guard.recover(ACCOUNT,slot.operationId,()=>true),true);
    assert.equal(session.stop().canResumeSingle,true);
});

test('revoked authorization falls back without making any upstream request', async () => {
    const guard=new ConnectionGuard();
    const session=newSession(guard,fakeAdapter({
        stillAuthorized:()=>false,capture:()=>assert.fail('should not capture')
    }));
    const status=await session.tick({now:NOW});
    assert.equal(status.reason,'authorization_changed');
    assert.equal(status.canResumeSingle,true);
});

test('BufferIQ lowers capture capacity using measured closure/validation duration and falls back on insufficient headroom',async()=>{
    let elapsed=0,captures=0;
    const guard=new ConnectionGuard();
    const session=new BurstSyncSession({guard,evidence:evidence(),channelKeys:[A,B],initialPlayheadMs:NOW-60000,now:NOW,
        monotonic:()=>elapsed,adapter:fakeAdapter({
            capture(request){captures++;elapsed+=captures===1?4000:6500;return request;},
            confirmClosed(){elapsed+=200;return true;}
        })});
    const first=await session.tick({now:NOW});
    assert.equal(first.state,'prefill');
    assert.ok(first.captureRate<4&&first.captureRate>2.4);
    const second=await session.tick({now:NOW+10000});
    assert.equal(second.reason,'capture_capacity_degraded');
    assert.equal(second.canResumeSingle,true);
    await session.tick({now:NOW+20000});
    assert.equal(captures,2);
});

test('StreamPilot uses measured whole-object boundaries despite arbitrary browser playhead positions',()=>{
    const capability=assessCapability(evidence(),NOW),channels=pair(),t=channels[0].playheadMs;
    Object.assign(channels[0],{wholeRangeMs:12000,captureAnchorMs:t});
    for(const c of channels){verified(c.inventory,t,t+36000);c.playheadMs=t+4321;}
    const p=planBurst({capability,channels,now:NOW,playing:true});
    assert.equal(p.action,'capture');assert.equal(p.channelKey,A);
    assert.equal(p.startMs,t+36000);assert.equal(p.endMs,t+48000);
    // Cannot extend past provider replay edge or into already verified media.
    const edgeLimited=planBurst({capability,channels,now:t+47000+capability.availableDelayMs,playing:true});
    assert.notEqual(edgeLimited.channelKey,A);
    verified(channels[0].inventory,t+44000,t+48000);
    const overlap=planBurst({capability,channels,now:NOW,playing:true});
    assert.notEqual(overlap.channelKey,A);
});
test('24 simulated hours with one fixed whole-object channel and one flexible HLS channel',()=>{
    let now=NOW,cap=assessCapability(evidence(now),now),playing=false,operations=0;
    const channels=pair(),anchor=channels[0].playheadMs,end=NOW+86400000;
    Object.assign(channels[0],{wholeRangeMs:12000,captureAnchorMs:anchor});
    while(now<end){
        if(now>=cap.expiresAt-60000)cap=assessCapability(evidence(now),now);
        const p=planBurst({capability:cap,channels,now,playing});
        assert.notEqual(p.action,'single',p.reason);
        if(p.action==='ready'){playing=true;continue;}
        const elapsed=p.action==='capture'?p.estimatedMs:1000;
        if(playing)for(const c of channels){
            assert.ok(c.inventory.contiguousMs(c.playheadMs)>=elapsed);
            c.playheadMs+=elapsed;
        }
        now+=elapsed;
        if(p.action==='capture'){
            const c=channels.find(c=>c.key===p.channelKey);
            if(c===channels[0]){
                assert.equal(p.endMs-p.startMs,12000);
                assert.equal((p.startMs-anchor)%12000,0);
                operations++;
            }
            verified(c.inventory,p.startMs,p.endMs);
            assert.ok(c.inventory.contiguousMs(c.playheadMs)<=48000);
        }
    }
    assert.ok(playing&&operations>1000);
});
test('partial replay cannot be credited as a verified whole object',async()=>{
    const guard=new ConnectionGuard(),session=new BurstSyncSession({guard,evidence:evidence(),channelKeys:[A,B],
        initialPlayheadMs:NOW-60000,now:NOW,wholeRangeChannels:[A],
        adapter:fakeAdapter({validateStoredRange:r=>({...r,endMs:r.startMs+4000,verified:true})})});
    const result=await session.tick({now:NOW});
    assert.equal(result.reason,'media_range_unverified');
    assert.equal(result.canResumeSingle,true);
    assert.ok(result.buffers.every(b=>b.bufferedMs===0));
});
