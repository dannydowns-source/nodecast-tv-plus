'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const {buildNativeOutputArgs,validNativePlaylist,NATIVE_SEGMENT}=require('../server/services/timeshiftNative');
const {RecordingCatalogue}=require('../server/services/recordingCatalogue');
const {saveRecentDvr}=require('../server/services/smartRecordBuffer');
const {SharedDvrRecorder}=require('../server/services/sharedDvrRecorder');
function run(tool,args){
    const result=spawnSync(tool,args,{encoding:'utf8',timeout:180000,windowsHide:true});
    assert.equal(result.status,0,result.stderr||String(result.error||''));
    return result.stdout;
}
async function main(){
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'native-smartrecord-'));
    try{
        const src=path.join(root,'rolling'),input=path.join(root,'input.ts');
        await fs.mkdir(src);
        run('ffmpeg',['-hide_banner','-loglevel','error','-filter_threads','1',
            '-f','lavfi','-i','testsrc2=size=3840x2160:rate=2','-f','lavfi','-i','anullsrc=r=48000:cl=stereo',
            '-t','8','-c:v','libx265','-pix_fmt','yuv420p10le','-preset','ultrafast','-threads:v','2',
            '-x265-params','pools=2:frame-threads=1:log-level=error:keyint=4:min-keyint=4:scenecut=0','-c:a','aac',input]);
        run('ffmpeg',['-hide_banner','-loglevel','error','-i',input,...buildNativeOutputArgs(src,20,2)]);
        const playlist=await fs.readFile(path.join(src,'index.m3u8'),'utf8');
        assert.ok(validNativePlaylist(playlist));
        const names=playlist.split(/\r?\n/).filter(line=>NATIVE_SEGMENT.test(line));
        assert.ok(names.length>=3);
        const catalogue=new RecordingCatalogue(path.join(root,'recordings'));
        const lease={captureId:'capture',viewerLeaseId:'lease',viewerId:'owner'};
        let visible=names,initPath=path.join(src,'init.mp4');
        const timeshift={
            async getPlaylist(given){
                assert.deepEqual(given,lease);
                return '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n'+visible.map(name=>'#EXTINF:2,\n'+name).join('\n');
            },
            async getSegmentPath(given){
                assert.deepEqual({...given,segmentName:undefined},{...lease,segmentName:undefined});
                return given.segmentName==='init.mp4'?initPath:path.join(src,given.segmentName);
            }
        };
        const readStorage=async()=>({recordingHeadroomBytes:1024**3});
        const clip=await saveRecentDvr({catalogue,timeshift,lease,seconds:4,title:'4K clip',ownerId:'owner',readStorage});
        assert.equal(clip.mediaFormat,'fmp4');assert.equal(clip.durationSeconds,4);
        const check=async row=>{
            const filename=catalogue.mediaPath(row.id,row.mediaFormat);
            assert.ok(filename.endsWith('.mp4'));
            const probe=JSON.parse(run('ffprobe',['-v','error','-count_packets','-show_entries',
                'stream=codec_name,codec_type,profile,width,height,pix_fmt,nb_read_packets','-of','json',filename]));
            const video=probe.streams.find(s=>s.codec_type==='video');
            assert.equal(video.codec_name,'hevc');assert.equal(video.profile,'Main 10');
            assert.equal(video.width,3840);assert.equal(video.height,2160);assert.equal(video.pix_fmt,'yuv420p10le');
            assert.ok(Number(video.nb_read_packets)>=4);
            assert.equal(probe.streams.find(s=>s.codec_type==='audio')?.codec_name,'aac');
            return filename;
        };
        const filename=await check(clip);
        const playback=await catalogue.acquirePlayback(clip.id,{id:'owner'});
        assert.equal(playback.mediaFormat,'fmp4');assert.equal(playback.filename,filename);
        await assert.rejects(catalogue.deleteCompleted(clip.id,{id:'owner'}),/in use/);
        playback.release();
        await catalogue.deleteCompleted(clip.id,{id:'owner'});
        await assert.rejects(fs.stat(filename),/ENOENT/);

        const shared=new SharedDvrRecorder({catalogue,timeshift,autoPoll:false,readStorage});
        visible=names.slice(0,1);
        const row=await shared.start({lease,title:'4K live',ownerId:'owner',durationSeconds:4});
        visible=names.slice(0,2);await shared.tick();
        visible=names.slice(0,3);await shared.tick();
        const saved=(await catalogue.read()).find(r=>r.id===row.id);
        assert.equal(saved.state,'completed');assert.equal(saved.outcome,'duration');assert.equal(saved.durationSeconds,4);
        await check(saved);

        visible=names.slice(0,1);
        const partial=await shared.start({lease,title:'4K partial',ownerId:'owner',durationSeconds:20});
        visible=names.slice(0,2);await shared.tick();
        // Different generation, even with identical init bytes, must not be stitched.
        initPath=path.join(root,'changed-init.mp4');await fs.copyFile(path.join(src,'init.mp4'),initPath);
        visible=names.slice(0,3);await shared.tick();
        const interrupted=(await catalogue.read()).find(r=>r.id===partial.id);
        assert.equal(interrupted.state,'completed');assert.equal(interrupted.outcome,'interrupted');assert.equal(interrupted.durationSeconds,2);
        await check(interrupted);
        // Corrupt native initialization and fragment data cannot be published.
        initPath=path.join(root,'bad-init.mp4');await fs.writeFile(initPath,Buffer.alloc(16));
        visible=names.slice(0,2);
        await assert.rejects(saveRecentDvr({catalogue,timeshift,lease,seconds:4,title:'Bad init',ownerId:'owner',readStorage}));
        initPath=path.join(src,'init.mp4');
        const fragment=path.join(src,names[1]),original=await fs.readFile(fragment);
        try{
            await fs.writeFile(fragment,original.subarray(0,original.length-1));
            await assert.rejects(saveRecentDvr({catalogue,timeshift,lease,seconds:4,title:'Bad fragment',ownerId:'owner',readStorage}),/box size|truncated/);
        }finally{await fs.writeFile(fragment,original);}
        assert.equal((await catalogue.read()).filter(r=>r.state==='completed').length,2);
        assert.deepEqual((await fs.readdir(src)).sort(),['index.m3u8','init.mp4',...names].sort());
        console.log('Native SmartRecord HEVC 4K Main10 clip, continuous capture, generation guard, playback lease and deletion passed');
    }finally{await fs.rm(root,{recursive:true,force:true});}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
