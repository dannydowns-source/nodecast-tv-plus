'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {spawnSync}=require('node:child_process');
const {RecordingCatalogue}=require('../server/services/recordingCatalogue');
const {selectBufferSegments,saveRecentDvr}=require('../server/services/smartRecordBuffer');

function run(tool,args) {
    const result=spawnSync(tool,args,{encoding:'utf8',windowsHide:true});
    assert.equal(result.status,0,result.stderr||String(result.error||''));
    return result.stdout;
}
async function main() {
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'smartrecord-'));
    try {
        const src=path.join(dir,'rolling'),dest=path.join(dir,'permanent');
        await fs.mkdir(src);
        run('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=160x90:rate=25',
            '-t','6','-c:v','libx264','-g','50','-sc_threshold','0','-pix_fmt','yuv420p',
            '-f','hls','-hls_time','2','-hls_list_size','0','-hls_segment_filename',
            path.join(src,'seg%06d.ts'),path.join(src,'index.m3u8')]);
        const playlist=await fs.readFile(path.join(src,'index.m3u8'),'utf8');
        const tail=selectBufferSegments(playlist,4);
        assert.equal(tail.segments.length,2);
        assert.equal(tail.durationSeconds,4);
        assert.throws(()=>selectBufferSegments(playlist,901),/duration/);
        assert.throws(()=>selectBufferSegments('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n',60),/Compatible/);
        assert.throws(()=>selectBufferSegments('#EXTM3U\n#EXTINF:2,\nhttps://example.invalid/something.ts',60),/Invalid/);
        assert.equal(selectBufferSegments('#EXTM3U\n#EXTINF:2,\nseg000001.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:2,\nseg000003.ts',60).segments.length,1);
        assert.equal(selectBufferSegments('#EXTM3U\n#EXTINF:2,\nseg000001.ts\n#EXTINF:2,\nseg000003.ts',60).segments.length,1);
        const catalogue=new RecordingCatalogue(dest);
        const lease={captureId:'capture',viewerLeaseId:'lease',viewerId:'owner'};
        const check=given=>{assert.equal(given.captureId,'capture');assert.equal(given.viewerLeaseId,'lease');assert.equal(given.viewerId,'owner');};
        const timeshift={
            async getPlaylist(given){check(given);return playlist;},
            async getSegmentPath(given){check(given);return path.join(src,given.segmentName);}
        };
        const options={catalogue,timeshift,lease,seconds:4,title:'Saved live TV',ownerId:'owner',
            readStorage:async()=>({recordingHeadroomBytes:1024**3})};
        const row=await saveRecentDvr(options);
        assert.equal(row.state,'completed');
        assert.equal(row.durationSeconds,4);
        const file=catalogue.mediaPath(row.id);
        const probe=JSON.parse(run('ffprobe',['-v','error','-show_streams','-show_format','-of','json',file]));
        assert.equal(probe.streams[0].codec_name,'h264');
        assert.ok(Number(probe.format.duration)>=3.8);
        assert.equal((await fs.readdir(src)).length,4,'Rolling media unchanged');
        await assert.rejects(catalogue.deleteCompleted(row.id,{id:'other'}),/not found/);
        await catalogue.setProtected(row.id,true,{id:'owner'});
        await assert.rejects(catalogue.deleteCompleted(row.id,{id:'owner'}),/protected/);
        await catalogue.setProtected(row.id,false,{id:'owner'});
        const playback=await catalogue.acquirePlayback(row.id,{id:'owner'});
        await assert.rejects(catalogue.deleteCompleted(row.id,{id:'owner'}),/in use/);
        playback.release();
        assert.deepEqual(await catalogue.deleteCompleted(row.id,{id:'owner'}),{deleted:true});
        await assert.rejects(fs.stat(file),/ENOENT/);
        assert.equal((await catalogue.read()).length,0);
        await assert.rejects(saveRecentDvr({...options,readStorage:async()=>({recordingHeadroomBytes:0})}),/Insufficient/);
        await assert.rejects(saveRecentDvr({...options,timeshift:{...timeshift,getSegmentPath:async()=>null}}),/expired/);
        assert.equal((await catalogue.read()).filter(r=>r.state==='completed').length,0);
        assert.deepEqual((await fs.readdir(dest)).sort(),['recordings.json']);
        await assert.rejects(saveRecentDvr({...options,lease:{...lease,viewerId:'other'}}));
        console.log('SmartRecord buffer, media validity, failure cleanup and recording ownership tests passed');
    } finally {await fs.rm(dir,{recursive:true,force:true});}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
