'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const exec=promisify(execFile);
const {BurstSyncStore,createTsProbe}=require('../server/services/burstSyncStore');
const A='b'.repeat(64), B='c'.repeat(64), NOW=1700000000000;

async function useStore(t,config={}) {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'burstsync-test-'));
    const store=await BurstSyncStore.create({root,channelKeys:[A,B],probe:()=>true,...config});
    t.after(async()=>{await store.close();await fs.rm(root,{recursive:true,force:true});});
    return {root,store};
}
const input=(channelKey,startMs,endMs,media=Buffer.alloc(400))=>({
    channelKey,startMs,endMs,absoluteTimeVerified:true,media
});

test('store commits private segments, validates contiguous receipts and rejects cross-channel reads',async t=>{
    const {store}=await useStore(t);
    const s1=await store.commitSegment(input(A,NOW,NOW+4000));
    const s2=await store.commitSegment(input(A,NOW+4000,NOW+8000));
    const sb=await store.commitSegment(input(B,NOW,NOW+4000));
    assert.equal(store.stats().segments,3);
    const request={channelKey:A,startMs:NOW,endMs:NOW+8000};
    assert.deepEqual(await store.validateStoredRange([s1,s2],request),
        {...request,verified:true});
    assert.deepEqual(await store.validateStoredRange([s1],request),
        {...request,endMs:NOW+4000,verified:true});
    assert.equal(await store.validateStoredRange([s1,sb],request),null);
    assert.equal(await store.validateStoredRange([s2,s1],request),null);
    assert.deepEqual(await store.readSegment(A,s1.id),Buffer.alloc(400));
    await assert.rejects(store.readSegment(B,s1.id),{code:'segment_not_found'});
    await assert.rejects(store.readSegment(A,'../../secret'),{code:'segment_not_found'});
    const snapshot=await store.snapshot(A,NOW,NOW+8000);
    assert.match(snapshot,/#EXT-X-PLAYLIST-TYPE:VOD/);
    assert.ok(snapshot.includes(s1.id+'.ts')&&snapshot.includes(s2.id+'.ts'));
    assert.ok(!snapshot.includes(sb.id));
    assert.ok(!snapshot.includes('http'));
});

test('quota failure and overlapping media never discard playable data; eviction returns exact intervals',async t=>{
    const {store}=await useStore(t,{maxBytes:1024,windowMs:8000});
    const s1=await store.commitSegment(input(A,NOW,NOW+4000));
    const s2=await store.commitSegment(input(A,NOW+4000,NOW+8000));
    await assert.rejects(store.commitSegment(input(A,NOW+1000,NOW+5000)),{code:'overlapping_segment'});
    await assert.rejects(store.commitSegment(input(B,NOW,NOW+4000)),{code:'store_quota'});
    assert.equal(store.stats().segments,2);
    assert.deepEqual(await store.evictBefore(A,NOW+3999),[]);
    assert.deepEqual(await store.evictBefore(A,NOW+4000),[s1]);
    assert.equal(await store.validateStoredRange([s1],{channelKey:A,startMs:NOW,endMs:NOW+4000}),null);
    await assert.rejects(store.snapshot(A,NOW,NOW+8000),{code:'snapshot_gap'});
    await assert.rejects(store.commitSegment(input(A,NOW+12000,NOW+16000)),{code:'retention_requires_eviction'});
    assert.deepEqual(await store.readSegment(A,s2.id),Buffer.alloc(400));
    await store.commitSegment(input(A,NOW+8000,NOW+12000));
    assert.equal(store.stats().segments,2);
});

test('unchecked absolute timestamps, corrupt media and concurrent writes fail without publishing',async t=>{
    let start,finish;
    const started=new Promise(r=>start=r), finished=new Promise(r=>finish=r);
    const {root,store}=await useStore(t,{probe:()=>{start();return finished;}});
    await assert.rejects(store.commitSegment({...input(A,NOW,NOW+4000),absoluteTimeVerified:false}),{code:'invalid_media_segment'});
    const pending=store.commitSegment(input(A,NOW,NOW+4000));
    await started;
    await assert.rejects(store.commitSegment(input(B,NOW,NOW+4000)),{code:'store_write_busy'});
    finish(false);
    await assert.rejects(pending,{code:'media_validation_failed'});
    assert.equal(store.stats().segments,0);
    const dir=path.join(root,(await fs.readdir(root))[0]);
    assert.deepEqual(await fs.readdir(dir),[]);
});

test('synthetic real MPEG-TS fixture: local FFprobe validates duration and keyframe, rejects corrupt media',async t=>{
    // Use generated colour bars, not an external stream or provider account.
    const ffmpeg=process.env.BURSTSYNC_FFMPEG||'/usr/bin/ffmpeg';
    const ffprobe=process.env.BURSTSYNC_FFPROBE||'/usr/bin/ffprobe';
    await fs.access(ffmpeg);await fs.access(ffprobe);
    const {root,store}=await useStore(t,{probe:createTsProbe(ffprobe)});
    const fixture=path.join(root,'synthetic.ts');
    await exec(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=size=160x90:rate=25',
        '-t','4','-an','-c:v','mpeg2video','-g','25','-f','mpegts',fixture],
        {timeout:15000,maxBuffer:1024*1024});
    const bytes=await fs.readFile(fixture);
    const s=await store.commitSegment(input(A,NOW,NOW+4000,bytes));
    assert.deepEqual(await store.readSegment(A,s.id),bytes);
    await assert.rejects(store.commitSegment(input(B,NOW,NOW+8000,bytes)),{code:'media_validation_failed'});
    await assert.rejects(store.commitSegment(input(B,NOW,NOW+4000,Buffer.from('not media'))));
    assert.equal(store.stats().segments,1);
});

test('same-size disk corruption invalidates receipt and segment read',async t=>{
    const {root,store}=await useStore(t);
    const s=await store.commitSegment(input(A,NOW,NOW+4000));
    const dir=path.join(root,(await fs.readdir(root))[0]);
    await fs.writeFile(path.join(dir,s.id+'.ts'),Buffer.alloc(400,1));
    assert.equal(await store.validateStoredRange([s],{channelKey:A,startMs:NOW,endMs:NOW+4000}),null);
    await assert.rejects(store.readSegment(A,s.id),{code:'segment_integrity_failed'});
    await assert.rejects(store.snapshot(A,NOW,NOW+4000),{code:'segment_integrity_failed'});
});

test('session and rolling store integration: two independent real synthetic clips and serialized local replay captures',async t=>{
    const {ConnectionGuard}=require('../server/services/burstSyncCore');
    const {BurstSyncSession}=require('../server/services/burstSyncSession');
    const ffmpeg=process.env.BURSTSYNC_FFMPEG||'/usr/bin/ffmpeg';
    const ffprobe=process.env.BURSTSYNC_FFPROBE||'/usr/bin/ffprobe';
    const {root,store}=await useStore(t,{probe:createTsProbe(ffprobe)});
    const fixtures=new Map();
    for(const [key,color] of [[A,'red'],[B,'blue']]){
        const file=path.join(root,color+'.ts');
        await exec(ffmpeg,['-v','error','-f','lavfi','-i','color=c='+color+':size=160x90:rate=25',
            '-t','4','-an','-c:v','mpeg2video','-g','25','-f','mpegts',file],{timeout:15000});
        fixtures.set(key,await fs.readFile(file));
    }
    const accountKey='a'.repeat(64), guard=new ConnectionGuard();
    const evidence={authorized:true,replayAuthorized:true,accountKey,accountLimit:1,
        externalConnections:0,existingInputClosed:true,globalExclusivityVerified:true,timestamped:true,exactRange:true,
        independentRanges:true,retentionMs:7200000,availableDelayMs:4000,switchMs:250,
        observations:[A,B].flatMap(channelKey=>Array.from({length:3},(_,i)=>({
            channelKey,at:NOW-i,startMs:NOW-60000+i*12000,endMs:NOW-48000+i*12000,mediaMs:12000,elapsedMs:3000,
            exactRangeConfirmed:true,releaseConfirmed:true
        })))};
    let upstream=0, peak=0, operations=0;
    const session=new BurstSyncSession({guard,evidence,channelKeys:[A,B],
        initialPlayheadMs:NOW-60000,now:NOW,adapter:{
            stillAuthorized:()=>true,
            async capture(request){
                upstream++;peak=Math.max(peak,upstream);operations++;
                const receipt=[];
                for(let cursor=request.startMs;cursor<request.endMs;cursor+=4000){
                    assert.ok(cursor+4000<=request.endMs);
                    receipt.push(await store.commitSegment(input(request.channelKey,cursor,cursor+4000,fixtures.get(request.channelKey))));
                }
                return receipt;
            },
            confirmClosed:()=>{upstream--;return upstream===0;},
            validateStoredRange:(delivery,request)=>store.validateStoredRange(delivery,request)
        }});
    let result;
    for(let i=0;i<6;i++){result=await session.tick({now:NOW+i*4000});if(result.state==='ready')break;}
    assert.equal(result.state,'ready');assert.equal(peak,1);assert.equal(upstream,0);
    assert.equal(operations,4);assert.equal(store.stats().segments,12);
    for(const channelKey of [A,B]){
        const manifest=await store.snapshot(channelKey,NOW-60000,NOW-36000);
        assert.equal((manifest.match(/#EXTINF:/g)||[]).length,6);
    }
    assert.equal(session.stop().canResumeSingle,true);
});

test('live readers append only exact contiguous media, slide with stable sequences, and protect paused readers',async t=>{
    const {store}=await useStore(t,{windowMs:120000});
    const ra=await store.openLiveReader(A,NOW,{targetDurationSeconds:4,maxEntries:8});
    const rb=await store.openLiveReader(B,NOW,{targetDurationSeconds:4,maxEntries:8});
    await assert.rejects(store.openLiveReader(A,NOW),{code:'live_reader_exists'});
    assert.equal((await store.liveManifest(ra)).manifest,null);
    const a=[];
    // Deliberately leave a gap at the second segment.
    for(const i of [0,2,3,4,5,6,7,8,9]){
        a[i]=await store.commitSegment(input(A,NOW+i*4000,NOW+(i+1)*4000));
    }
    const b=await store.commitSegment(input(B,NOW,NOW+4000));
    let m=await store.liveManifest(ra);
    assert.equal(m.segments.length,1);
    assert.equal(m.waitingForMs,NOW+4000);
    assert.deepEqual(await store.evictBefore(A,NOW+40000),[]);
    assert.deepEqual(await store.readLiveSegment(ra,a[0].id),Buffer.alloc(400));
    await assert.rejects(store.readLiveSegment(ra,a[2].id),{code:'segment_not_found'});
    await assert.rejects(store.acknowledgeLiveSegment(ra,a[2].id),{code:'invalid_live_ack'});
    a[1]=await store.commitSegment(input(A,NOW+4000,NOW+8000));
    m=await store.liveManifest(ra);
    assert.equal(m.segments.length,8);
    assert.deepEqual(m.segments.map(s=>s.id),a.slice(0,8).map(s=>s.id));
    assert.match(m.manifest,/#EXT-X-MEDIA-SEQUENCE:0\n/);
    assert.doesNotMatch(m.manifest,/ENDLIST|PLAYLIST-TYPE|https?:/);
    const bm=await store.liveManifest(rb);
    assert.equal(bm.segments.length,1);
    assert.ok(!bm.manifest.includes(a[0].id));
    await assert.rejects(store.readLiveSegment(rb,a[0].id),{code:'segment_not_found'});
    const ack=await store.acknowledgeLiveSegment(ra,a[7].id);
    assert.equal(ack.sequence,5);
    assert.equal(ack.protectedFromMs,NOW+20000);
    assert.deepEqual(await store.evictBefore(A,NOW+40000),a.slice(0,5));
    m=await store.liveManifest(ra);
    assert.match(m.manifest,/#EXT-X-MEDIA-SEQUENCE:5\n/);
    assert.match(m.manifest,/#EXT-X-DISCONTINUITY-SEQUENCE:5\n/);
    assert.deepEqual(m.segments.map(s=>s.id),a.slice(5).map(s=>s.id));
    await assert.rejects(store.readLiveSegment(ra,a[0].id),{code:'segment_not_found'});
    await assert.rejects(store.acknowledgeLiveSegment(ra,a[5].id),{code:'invalid_live_ack'});
    assert.deepEqual(await store.evictBefore(B,NOW+40000),[]);
    await store.closeLiveReader(rb);
    assert.deepEqual(await store.evictBefore(B,NOW+40000),[b]);
    await assert.rejects(store.liveManifest(rb),{code:'live_reader_not_found'});
});

test('live reader refuses a segment above fixed target duration without publishing a partial update',async t=>{
    const {store}=await useStore(t);
    const reader=await store.openLiveReader(A,NOW,{targetDurationSeconds:4});
    const first=await store.commitSegment(input(A,NOW,NOW+4000));
    const long=await store.commitSegment(input(A,NOW+4000,NOW+10000));
    await assert.rejects(store.liveManifest(reader),{code:'live_target_duration_exceeded'});
    await assert.rejects(store.readLiveSegment(reader,first.id),{code:'segment_not_found'});
    await assert.rejects(store.readLiveSegment(reader,long.id),{code:'segment_not_found'});
});

test('two independent real HLS readers decode across segment boundaries using only local generated media',async t=>{
    const ffmpeg=process.env.BURSTSYNC_FFMPEG||'/usr/bin/ffmpeg';
    const ffprobe=process.env.BURSTSYNC_FFPROBE||'/usr/bin/ffprobe';
    const {root,store}=await useStore(t,{probe:createTsProbe(ffprobe)});
    const ids=[];
    for(const [key,color] of [[A,'red'],[B,'blue']]){
        const file=path.join(root,color+'.ts');
        await exec(ffmpeg,['-v','error','-f','lavfi','-i','color=c='+color+':size=160x90:rate=25',
            '-t','2','-an','-c:v','mpeg2video','-g','25','-f','mpegts',file],{timeout:15000});
        const media=await fs.readFile(file);
        const reader=await store.openLiveReader(key,NOW,{targetDurationSeconds:2});
        for(let i=0;i<3;i++)await store.commitSegment(input(key,NOW+i*2000,NOW+(i+1)*2000,media));
        const playlist=await store.liveManifest(reader);
        assert.equal(playlist.segments.length,3);
        const dir=path.join(root,color);
        await fs.mkdir(dir);
        for(const receipt of playlist.segments)
            await fs.writeFile(path.join(dir,receipt.id+'.ts'),await store.readLiveSegment(reader,receipt.id));
        const manifest=path.join(dir,'index.m3u8');
        await fs.writeFile(manifest,playlist.manifest);
        ids.push(manifest);
    }
    // Decode 75 frames from each 25fps playlist concurrently. Each segment
    // has only 50 frames, so this must cross a discontinuity/segment boundary.
    const outputs=await Promise.all(ids.map(file=>exec(ffmpeg,['-v','error','-protocol_whitelist','file,crypto,data',
        '-live_start_index','0','-i',file,'-frames:v','75','-an','-f','framemd5','-'],
        {timeout:15000,maxBuffer:1024*1024})));
    const frames=outputs.map(({stdout})=>stdout.split('\n').filter(line=>/^\d+,/.test(line)));
    assert.equal(frames[0].length,75);
    assert.equal(frames[1].length,75);
    assert.notEqual(frames[0][0].split(',').at(-1),frames[1][0].split(',').at(-1));
});

test('committed local playback reads do not wait behind an in-flight media probe',async t=>{
    let releaseProbe,probeStarted,hold=false;
    const started=new Promise(r=>probeStarted=r), blocked=new Promise(r=>releaseProbe=r);
    const {store}=await useStore(t,{probe:async()=>{if(hold){probeStarted();await blocked;}return true;}});
    const first=await store.commitSegment(input(A,NOW,NOW+4000));
    const reader=await store.openLiveReader(A,NOW,{targetDurationSeconds:4});
    await store.liveManifest(reader);
    hold=true;
    const commit=store.commitSegment(input(A,NOW+4000,NOW+8000));
    await started;
    try{
        let timer;
        const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('read stalled behind probe')),1000);});
        try{
            assert.deepEqual(await Promise.race([store.readLiveSegment(reader,first.id),timeout]),Buffer.alloc(400));
        }finally{clearTimeout(timer);}
    }finally{releaseProbe();await commit;}
});

test('in-flight immutable reads pin receipts against eviction and close waits for read completion',async t=>{
    const {root,store}=await useStore(t);
    const s=await store.commitSegment(input(A,NOW,NOW+4000));
    const dir=path.join(root,(await fs.readdir(root))[0]);
    const target=path.join(dir,s.id+'.ts');
    const original=fs.readFile;
    let release,begin;
    const started=new Promise(r=>begin=r),blocked=new Promise(r=>release=r);
    fs.readFile=async function(file,...args){
        if(file===target){begin();await blocked;}
        return original.call(this,file,...args);
    };
    try{
        const read=store.readSegment(A,s.id);
        await started;
        assert.deepEqual(await store.evictBefore(A,NOW+4000),[]);
        let closed=false;
        const closing=store.close().then(()=>{closed=true;});
        await new Promise(r=>setImmediate(r));
        assert.equal(closed,false);
        await assert.rejects(store.readSegment(A,s.id),{code:'store_closed'});
        release();
        assert.deepEqual(await read,Buffer.alloc(400));
        await closing;assert.equal(closed,true);
    }finally{release();fs.readFile=original;}
});

test('SmartRemux verified MP4 replay preserves H.264 and HEVC without re-encoding, publishes only probed TS',async t=>{
    const {createSmartRemux}=require('../server/services/burstSyncSmartRemux');
    const {createReplayAdapter}=require('../server/services/burstSyncReplay');
    const ffmpeg=process.env.BURSTSYNC_FFMPEG||'/usr/bin/ffmpeg';
    const ffprobe=process.env.BURSTSYNC_FFPROBE||'/usr/bin/ffprobe';
    const {root,store}=await useStore(t,{probe:createTsProbe(ffprobe)});
    const remux=createSmartRemux({root,ffmpeg,ffprobe});
    for(const [i,codec] of ['libx264','libx265'].entries()){
        const file=path.join(root,codec+'.mp4');
        await exec(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=size=160x90:rate=25',
            '-t','4','-an','-c:v',codec,'-g','25','-preset','ultrafast','-bf','0',
            ...(codec==='libx265'?['-x265-params','pools=1:frame-threads=1:log-level=error']:[]),
            '-movflags','+faststart',file],{timeout:15000});
        const bytes=await fs.readFile(file),channelKey=i===0?A:B;
        const request={accountKey:'fixture',channelKey,operationId:'op'+i,startMs:NOW,endMs:NOW+4000};
        const replay=createReplayAdapter({store,remux,resolveReplay:()=>({url:'https://fixture.invalid/replay',format:'mp4'}),
            stillAuthorized:()=>true,resolveTarget:url=>({url}),requestObject:()=>({body:bytes,closed:true,error:null}),
            verifyProviderRelease:r=>({...r,released:true,activeConnections:0,checkedAtMs:Date.now()}),
            verifyAbsoluteTime:({request:r,segment,objectId,sha256})=>({verified:true,independent:true,channelKey:r.channelKey,
                operationId:r.operationId,objectId,sha256,startMs:segment.startMs,endMs:segment.endMs})});
        const [receipt]=await replay.capture(request);
        assert.equal(await replay.confirmClosed(request),true);
        const playable=await store.readSegment(channelKey,receipt.id);
        assert.notDeepEqual(playable,bytes);
        const output=path.join(root,codec+'.ts');await fs.writeFile(output,playable);
        const {stdout}=await exec(ffprobe,['-v','error','-select_streams','v:0','-show_entries','stream=codec_name','-of','json',output]);
        assert.equal(JSON.parse(stdout).streams[0].codec_name,i===0?'h264':'hevc');
        await assert.rejects(remux(bytes,8000),{code:'remux_media_unverified'});
    }
    await assert.rejects(remux(Buffer.from('invalid'),4000),{code:'remux_failed'});
    assert.ok(!(await fs.readdir(root)).some(name=>name.startsWith('remux-')));
});

test('SmartRemux packet inventory detects lost packets, shifted audio and changed frame timing',()=>{
    const {packetInventory,equivalent}=require('../server/services/burstSyncSmartRemux');
    const fixture={format:{format_name:'mov',duration:'4'},streams:[
        {index:0,codec_type:'video',codec_name:'h264'},{index:1,codec_type:'audio',codec_name:'aac'}],
        packets:[
            {stream_index:0,pts_time:'0',dts_time:'0',duration_time:'2',flags:'K'},
            {stream_index:0,pts_time:'2',dts_time:'2',duration_time:'2',flags:'_'},
            {stream_index:1,pts_time:'0',dts_time:'0',duration_time:'4',flags:'K'}
        ]};
    const a=packetInventory(fixture,'mov',4000);
    const shifted=structuredClone(fixture);shifted.packets[2].pts_time='0.25';
    assert.equal(equivalent(a,packetInventory(shifted,'mov',4000)),false);
    const dropped=structuredClone(fixture);dropped.packets.splice(1,1);
    assert.throws(()=>packetInventory(dropped,'mov',4000),{code:'remux_packet_gap'});
    const duration=structuredClone(fixture);duration.packets[1].duration_time='1.9';
    assert.throws(()=>packetInventory(duration,'mov',4000),{code:'remux_packet_gap'});
});

test('SmartRemux preserves aligned AAC with H.264 and refuses container edit/padding changes',async t=>{
    const {createSmartRemux}=require('../server/services/burstSyncSmartRemux');
    const ffmpeg=process.env.BURSTSYNC_FFMPEG||'/usr/bin/ffmpeg';
    const ffprobe=process.env.BURSTSYNC_FFPROBE||'/usr/bin/ffprobe';
    const {root}=await useStore(t);
    const remux=createSmartRemux({root,ffmpeg,ffprobe});
    const aligned=path.join(root,'aligned.mp4'),edited=path.join(root,'edited.mp4');
    const video=['-f','lavfi','-i','testsrc2=size=160x90:rate=25'];
    const audio=['-f','lavfi','-i','sine=frequency=400:sample_rate=48000'];
    const codecs=['-c:v','libx264','-preset','ultrafast','-g','25','-c:a','aac','-movflags','+faststart'];
    // 120 video frames and 225 complete AAC packets including encoder delay.
    await exec(ffmpeg,['-v','error',...video,'-itsoffset','0.021333',...audio,'-af','atrim=end_sample=229376',
        '-t','4.8',...codecs,'-use_editlist','0',aligned],{timeout:15000});
    const out=await remux(await fs.readFile(aligned),4800);
    const file=path.join(root,'aligned.ts');await fs.writeFile(file,out);
    const {stdout}=await exec(ffprobe,['-v','error','-show_entries','stream=codec_name,codec_type','-of','json',file]);
    assert.deepEqual(JSON.parse(stdout).streams.map(s=>s.codec_name),['h264','aac']);
    await exec(ffmpeg,['-v','error',...video,...audio,'-t','4',...codecs,'-use_editlist','0',edited],{timeout:15000});
    await assert.rejects(remux(await fs.readFile(edited),4000),{code:/^remux_(timeline_changed|packet_gap)$/});
});
