'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const exec=promisify(execFile);
const {BurstSyncStore,createTsProbe}=require('../server/services/burstSyncStore');
const {RecordingCatalogue}=require('../server/services/recordingCatalogue');
const {saveBurstSyncClip}=require('../server/services/burstSyncSmartRecord');
const A='a'.repeat(64),B='b'.repeat(64),NOW=1700000000000;
const ffmpeg=process.env.BURSTSYNC_FFMPEG||'/usr/bin/ffmpeg';
const ffprobe=process.env.BURSTSYNC_FFPROBE||'/usr/bin/ffprobe';
test('SmartRecord saves exact contiguous synthetic buffered footage to owner recording catalogue without upstream',async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'burstsync-clip-test-'));
    const store=await BurstSyncStore.create({root,channelKeys:[A,B],probe:createTsProbe(ffprobe)});
    const catalogue=new RecordingCatalogue(path.join(root,'recordings'));
    t.after(async()=>{await store.close();await fs.rm(root,{recursive:true,force:true});});
    const file=path.join(root,'source.ts');
    await exec(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=size=160x90:rate=25',
        '-t','2','-an','-c:v','mpeg2video','-g','25','-f','mpegts',file],{timeout:15000});
    const media=await fs.readFile(file);
    for(let i=0;i<2;i++)await store.commitSegment({channelKey:A,startMs:NOW+i*2000,
        endMs:NOW+(i+1)*2000,absoluteTimeVerified:true,media});
    assert.deepEqual(await store.recentRecordingRange(A,NOW+3999,30000),{startMs:NOW,endMs:NOW+2000});
    assert.deepEqual(await store.recentRecordingRange(A,NOW+4000,30000),{startMs:NOW,endMs:NOW+4000});
    await assert.rejects(store.recentRecordingRange(A,NOW+1000,30000),{code:'recording_gap'});
    const input={store,catalogue,channelKey:A,startMs:NOW,endMs:NOW+4000,title:'Local test clip',ownerId:7,
        ffmpeg,ffprobe,readStorage:async()=>({recordingHeadroomBytes:1024**3})};
    await assert.rejects(saveBurstSyncClip({...input,endMs:NOW+6000}),{code:'recording_gap'});
    assert.equal((await catalogue.read()).length,0);
    await assert.rejects(saveBurstSyncClip({...input,readStorage:async()=>({recordingHeadroomBytes:0})}),{code:'clip_storage_low'});
    assert.equal((await catalogue.read())[0].state,'failed');
    const clip=await saveBurstSyncClip(input);
    assert.equal(clip.state,'completed');assert.equal(clip.durationSeconds,4);
    assert.equal((await catalogue.listFor({id:8})).length,0);
    const lease=await catalogue.acquirePlayback(clip.id,{id:7});
    try{
        const {stdout}=await exec(ffmpeg,['-v','error','-protocol_whitelist','file,pipe','-i',lease.filename,
            '-an','-f','framemd5','-'],{timeout:15000,maxBuffer:1024*1024});
        assert.equal(stdout.split('\n').filter(l=>/^\d+,/.test(l)).length,100);
    }finally{lease.release();}
    assert.equal(store.stats().segments,2);
    assert.equal((await fs.readdir(catalogue.directory)).some(f=>f.startsWith('.burstsync-clip-')),false);
});

test('SmartRecord local H264/AAC clip preserves audio and video across independent TS fragments',async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'burstsync-av-clip-'));
    const store=await BurstSyncStore.create({root,channelKeys:[A,B],probe:createTsProbe(ffprobe)});
    const catalogue=new RecordingCatalogue(path.join(root,'recordings'));
    t.after(async()=>{await store.close();await fs.rm(root,{recursive:true,force:true});});
    const file=path.join(root,'source.ts');
    await exec(ffmpeg,['-v','error','-f','lavfi','-i','color=c=red:size=160x90:rate=25',
        '-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','4','-c:v','libx264',
        '-pix_fmt','yuv420p','-preset','ultrafast','-g','25','-c:a','aac','-f','mpegts',file],{timeout:15000});
    const media=await fs.readFile(file);
    for(let i=0;i<2;i++)await store.commitSegment({channelKey:A,startMs:NOW+i*4000,
        endMs:NOW+(i+1)*4000,absoluteTimeVerified:true,media});
    const clip=await saveBurstSyncClip({store,catalogue,channelKey:A,startMs:NOW,endMs:NOW+8000,
        ownerId:7,title:'AV test',ffmpeg,ffprobe,readStorage:async()=>({recordingHeadroomBytes:1024**3})});
    assert.equal(clip.durationSeconds,8);
    const lease=await catalogue.acquirePlayback(clip.id,{id:7});
    try{
        const {stdout}=await exec(ffprobe,['-v','error','-show_entries','stream=codec_name','-of','json',lease.filename]);
        const names=JSON.parse(stdout).streams.map(s=>s.codec_name);
        assert.ok(names.includes('h264')&&names.includes('aac'));
    }finally{lease.release();}
});
