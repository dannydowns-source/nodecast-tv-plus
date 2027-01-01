'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const {RecordingCatalogue}=require('../server/services/recordingCatalogue');
const {SharedDvrRecorder}=require('../server/services/sharedDvrRecorder');

function run(tool,args){
    const result=spawnSync(tool,args,{encoding:'utf8',windowsHide:true});
    assert.equal(result.status,0,result.stderr||String(result.error||''));
    return result.stdout;
}

async function main(){
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'shared-dvr-'));
    try{
        const src=path.join(root,'rolling');
        await fs.mkdir(src);
        run('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=160x90:rate=25',
            '-t','8','-c:v','libx264','-g','50','-sc_threshold','0','-pix_fmt','yuv420p',
            '-f','hls','-hls_time','2','-hls_list_size','0','-hls_segment_filename',
            path.join(src,'seg%06d.ts'),path.join(src,'index.m3u8')]);
        const names=(await fs.readdir(src)).filter(n=>n.endsWith('.ts')).sort();
        assert.equal(names.length,4);
        const catalogue=new RecordingCatalogue(path.join(root,'saved'));
        const lease={captureId:'capture',viewerLeaseId:'viewer',viewerId:'owner'};
        let visible=[names[0]],detached=false,clock=0,free=1024**3,reads=0,finished=0;
        const timeshift={
            async getPlaylist(given){
                assert.deepEqual(given,lease);
                if(detached)throw new Error('Lease detached');
                return '#EXTM3U\n'+visible.map(name=>'#EXTINF:2,\n'+name).join('\n');
            },
            async getSegmentPath(given){
                assert.deepEqual({...given,segmentName:undefined},{...lease,segmentName:undefined});
                reads++;
                if(detached)throw new Error('Lease detached');
                return path.join(src,given.segmentName);
            }
        };
        const recorder=new SharedDvrRecorder({catalogue,timeshift,autoPoll:false,
            now:()=>clock,readStorage:async()=>({recordingHeadroomBytes:free})});
        const start=(durationSeconds=4)=>recorder.start({lease,title:'Live test',ownerId:'owner',durationSeconds,onFinish:()=>{finished++;}});
        const row=await start();
        await assert.rejects(start(),/busy/);
        await recorder.tick();assert.equal(reads,0,'Old media is not recorded');
        visible=names.slice(0,2);
        await Promise.all([recorder.tick(),recorder.tick()]);
        assert.equal(reads,1,'Concurrent ticks must not duplicate a segment');
        await recorder.tick();assert.equal(reads,1);
        visible=names.slice(0,3);await recorder.tick();
        assert.equal(recorder.active,null);
        let saved=(await catalogue.read()).find(r=>r.id===row.id);
        assert.equal(saved.state,'completed');assert.equal(saved.outcome,'duration');
        assert.equal(saved.durationSeconds,4);assert.equal(finished,1);
        const probe=JSON.parse(run('ffprobe',['-v','error','-show_format','-show_streams','-of','json',catalogue.mediaPath(row.id)]));
        assert.equal(probe.streams[0].codec_name,'h264');
        assert.ok(Number(probe.format.duration)>=3.8);

        visible=names.slice(0,1);
        const stop=await start(20);
        visible=names.slice(0,2);await recorder.tick();
        assert.equal(await recorder.stop(stop.id),true);
        saved=(await catalogue.read()).find(r=>r.id===stop.id);
        assert.equal(saved.outcome,'stopped');assert.equal(saved.durationSeconds,2);

        visible=names.slice(0,1);
        const gap=await start(20);
        visible=names.slice(0,2);await recorder.tick();
        visible=names.slice(3);await recorder.tick();
        saved=(await catalogue.read()).find(r=>r.id===gap.id);
        assert.equal(saved.outcome,'interrupted');assert.equal(saved.durationSeconds,2);

        visible=names.slice(0,1);
        const leave=await start(20);
        visible=names.slice(0,2);await recorder.tick();
        detached=true;await recorder.tick();detached=false;
        saved=(await catalogue.read()).find(r=>r.id===leave.id);
        assert.equal(saved.outcome,'interrupted');assert.equal(saved.durationSeconds,2);

        visible=names.slice(0,1);
        const storage=await start(20);
        visible=names.slice(0,2);await recorder.tick();
        free=0;visible=names.slice(0,3);await recorder.tick();free=1024**3;
        saved=(await catalogue.read()).find(r=>r.id===storage.id);
        assert.equal(saved.outcome,'storage-limit');assert.equal(saved.durationSeconds,2);
        assert.equal((await fs.stat(catalogue.mediaPath(storage.id))).size,(await fs.stat(path.join(src,names[1]))).size);

        visible=names.slice(0,1);
        const empty=await start(20);
        clock+=46000;await recorder.tick();
        saved=(await catalogue.read()).find(r=>r.id===empty.id);
        assert.equal(saved.state,'failed');
        await assert.rejects(fs.stat(catalogue.mediaPath(empty.id)),/ENOENT/);

        visible=names.slice(0,1);
        const deadline=await recorder.start({lease,title:'Scheduled end',ownerId:'owner',durationSeconds:20,
            deadlineAt:clock+5000,onFinish:()=>{finished++;}});
        visible=names.slice(0,2);await recorder.tick();
        clock+=5000;visible=names.slice(0,3);await recorder.tick();
        saved=(await catalogue.read()).find(r=>r.id===deadline.id);
        assert.equal(saved.outcome,'scheduled-end');assert.equal(saved.durationSeconds,2);
        visible=names.slice(0,1);
        const shutdown=await start(20);
        visible=names.slice(0,2);await recorder.tick();await recorder.shutdown();
        saved=(await catalogue.read()).find(r=>r.id===shutdown.id);
        assert.equal(saved.outcome,'shutdown');
        assert.equal(finished,8);
        await assert.rejects(start(),/busy/);
        assert.equal((await fs.readdir(src)).length,5,'Rolling media unchanged');
        console.log('Shared DVR recording: real media, deduplication, stop, gap, detach, storage, stall and shutdown passed');
    }finally{await fs.rm(root,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
