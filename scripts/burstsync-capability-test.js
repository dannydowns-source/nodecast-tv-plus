'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {ConnectionGuard}=require('../server/services/burstSyncCore');
const {CapabilityCollector}=require('../server/services/burstSyncCapability');
const accountKey='a'.repeat(64), A='b'.repeat(64), B='c'.repeat(64), epoch=1700000000000;
const args={accountKey,channelKeys:[A,B]};
function fixture({contract={},speed=3000,adapter={},onCapture}={}){
    const guard=new ConnectionGuard(), requests=[];
    let elapsed=0, active=0, peak=0, allowed=true;
    const base={...args,authorized:true,replayAuthorized:true,globalExclusivityVerified:true,accountLimit:1,
        externalConnections:0,existingInputClosed:true,timestamped:true,exactRange:true,independentRanges:true,
        retentionMs:7200000,availableDelayMs:4000,sampleStartMs:epoch-60000,...contract};
    const collector=new CapabilityCollector({guard,clock:()=>epoch+elapsed,monotonic:()=>elapsed,
        inspectAccount:()=>({...base,authorized:allowed}),
        adapter:{stillAuthorized:()=>allowed,capture(request){
            requests.push(request);active++;peak=Math.max(peak,active);elapsed+=speed;onCapture?.();return request;
        },confirmClosed(){active--;return active===0;},
        validateStoredRange:receipt=>({...receipt,verified:true}),...adapter}});
    return {collector,guard,requests,peak:()=>peak,revoke:()=>{allowed=false;}};
}
test('six distinct measured ranges with peak single upstream; conservative speed and fresh evidence',async()=>{
    const f=fixture();
    const result=await f.collector.collect(args);
    assert.equal(result.supported,true);
    assert.equal(result.rate,4);
    assert.equal(f.peak(),1);
    assert.equal(f.requests.length,6);
    for(const c of [A,B]){
        const ranges=f.requests.filter(r=>r.channelKey===c);
        assert.equal(ranges.length,3);
        assert.ok(ranges.every((r,i)=>i===0||ranges[i-1].endMs===r.startMs));
        assert.ok(ranges.every(r=>r.operationId&&r.accountKey===accountKey));
    }
    assert.equal(f.guard.status(accountKey).reserved,false);
    assert.equal(result.evidence.observations.length,6);
});
test('unknown global exclusivity, live-only, unavailable timestamp, or unauthorized source opens no media',async()=>{
    for(const contract of [{globalExclusivityVerified:false},{accountLimit:2},{externalConnections:1},
        {replayAuthorized:false},{existingInputClosed:false},{exactRange:false},{sampleStartMs:epoch}]){
        const f=fixture({contract});
        assert.equal((await f.collector.collect(args)).supported,false);
        assert.equal(f.requests.length,0);
        assert.equal(f.guard.status(accountKey).reserved,false);
    }
});
test('slow provider or partial media cannot pass admission',async()=>{
    const slow=fixture({speed:6000});
    assert.equal((await slow.collector.collect(args)).reason,'insufficient_capture_capacity');
    const partial=fixture({adapter:{validateStoredRange:r=>({...r,endMs:r.endMs-1000,verified:true})}});
    assert.equal((await partial.collector.collect(args)).reason,'measurement_range_unverified');
    assert.equal(partial.requests.length,1);
    assert.equal(partial.guard.status(accountKey).reserved,false);
});
test('active owner blocks measurement; concurrent collection also refused',async()=>{
    const f=fixture();
    const token=f.guard.reserveSession(accountKey);
    assert.equal((await f.collector.collect(args)).reason,'connection_busy');
    assert.equal(f.requests.length,0);
    f.guard.releaseSession(accountKey,token);
    const first=f.collector.collect(args);
    assert.equal((await f.collector.collect(args)).reason,'measurement_busy');
    assert.equal((await first).supported,true);
});
test('uncertain closure quarantines and blocks every new probe until positive recovery',async()=>{
    let released=false;
    const f=fixture({adapter:{confirmClosed:()=>released}});
    assert.equal((await f.collector.collect(args)).reason,'release_unconfirmed');
    assert.equal(f.guard.status(accountKey).state,'quarantined');
    assert.equal(f.guard.status(accountKey).reserved,true);
    assert.equal((await f.collector.collect(args)).reason,'measurement_busy');
    assert.equal(await f.collector.recover(),false);
    released=true;
    assert.equal(await f.collector.recover(),true);
    assert.deepEqual(f.guard.status(accountKey),{state:'idle',reserved:false});
});
test('authorization revoked during first capture stops subsequent requests',async()=>{
    let f;
    f=fixture({onCapture:()=>f.revoke()});
    const result=await f.collector.collect(args);
    assert.equal(result.supported,false);
    assert.equal(result.reason,'capability_changed');
    assert.equal(f.requests.length,1);
    assert.equal(f.guard.status(accountKey).reserved,false);
});

test('collector validates six actual local MPEG-TS samples through replay adapter and private store',async t=>{
    const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
    const {execFile}=require('node:child_process');
    const exec=require('node:util').promisify(execFile);
    const {BurstSyncStore,createTsProbe}=require('../server/services/burstSyncStore');
    const {createReplayAdapter}=require('../server/services/burstSyncReplay');
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'burstsync-measurement-'));
    const ffmpeg=process.env.BURSTSYNC_FFMPEG||'/usr/bin/ffmpeg';
    const ffprobe=process.env.BURSTSYNC_FFPROBE||'/usr/bin/ffprobe';
    const store=await BurstSyncStore.create({root,channelKeys:[A,B],probe:createTsProbe(ffprobe)});
    t.after(async()=>{await store.close();await fs.rm(root,{recursive:true,force:true});});
    const media=new Map();
    for(const [channel,color] of [[A,'red'],[B,'blue']]){
        const file=path.join(root,color+'.ts');
        await exec(ffmpeg,['-v','error','-f','lavfi','-i','color=c='+color+':size=160x90:rate=25',
            '-t','12','-an','-c:v','mpeg2video','-g','25','-f','mpegts',file],{timeout:20000});
        media.set(channel,await fs.readFile(file));
    }
    const guard=new ConnectionGuard(), requests=[];
    let elapsed=0, active=0, peak=0;
    const adapter=createReplayAdapter({store,stillAuthorized:()=>true,
        resolveReplay(req){
            requests.push(req);
            return 'http://fixture.test/'+req.channelKey+'/'+req.startMs+'.m3u8';
        },
        // Fixture supplies known generated programme mapping. This is not
        // evidence for any real provider's absolute timestamps or accounting.
        verifyProviderRelease:({accountKey,operationId,objectId})=>({released:active===0,activeConnections:active,
            accountKey,operationId,objectId,checkedAtMs:Date.now()}),
        verifyAbsoluteTime:({request,segment,media:bytes,objectId,sha256})=>({
            verified:segment.startMs===request.startMs&&segment.endMs===request.endMs&&bytes.equals(media.get(request.channelKey)),
            independent:true,channelKey:request.channelKey,operationId:request.operationId,objectId,sha256,
            startMs:segment.startMs,endMs:segment.endMs}),
        resolveTarget:url=>({url}),
        requestObject:async ({url})=>{
            active++;peak=Math.max(peak,active);
            const parts=new URL(url).pathname.slice(1).split('/');
            const channel=parts[0],start=Number(parts[1].split('.')[0]);
            const manifest=url.endsWith('.m3u8');
            const body=manifest?Buffer.from(['#EXTM3U','#EXT-X-PROGRAM-DATE-TIME:'+new Date(start).toISOString(),
                '#EXTINF:12.000,',start+'.ts','#EXT-X-ENDLIST',''].join('\n')):media.get(channel);
            elapsed+=manifest?100:2900;active--;
            return {body,closed:true};
        }
    });
    const collector=new CapabilityCollector({guard,adapter,clock:()=>epoch+elapsed,monotonic:()=>elapsed,
        inspectAccount:()=>({...args,authorized:true,replayAuthorized:true,globalExclusivityVerified:true,
            accountLimit:1,externalConnections:0,existingInputClosed:true,timestamped:true,exactRange:true,
            independentRanges:true,retentionMs:7200000,availableDelayMs:4000,sampleStartMs:epoch-60000})});
    const result=await collector.collect(args);
    assert.equal(result.supported,true,result.reason);
    assert.equal(result.rate,4);
    assert.equal(requests.length,6);
    assert.equal(peak,1);
    assert.equal(store.stats().segments,6);
    assert.deepEqual(guard.status(accountKey),{state:'idle',reserved:false});
});
