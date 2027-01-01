'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {spawnSync,spawn}=require('node:child_process');
const {RecordingCatalogue}=require('../server/services/recordingCatalogue');
const {RecordingPlayback}=require('../server/services/recordingPlayback');
function run(tool,args){
    const r=spawnSync(tool,args,{encoding:'utf8',timeout:120000,windowsHide:true});
    assert.equal(r.status,0,r.stderr||String(r.error||''));return r.stdout;
}
async function main(){
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'recording-playback-'));
    let service;
    try{
        const catalogue=new RecordingCatalogue(root),actor={id:'owner'};
        const mk=async(format)=>{
            const row=await catalogue.create({title:format,ownerId:actor.id,mediaFormat:format});
            await catalogue.transition(row.id,'pending','recording');
            const filename=catalogue.mediaPath(row.id,row.mediaFormat);
            const native=format==='fmp4';
            run('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=160x90:rate=25',
                '-t','4','-c:v',native?'libx265':'libx264','-threads:v','2',
                ...(native?['-x265-params','pools=2:frame-threads=1:log-level=error','-tag:v','hvc1','-movflags','+frag_keyframe+empty_moov']:[]),
                '-g','25','-pix_fmt','yuv420p','-f',native?'mp4':'mpegts',filename]);
            await catalogue.transition(row.id,'recording','completed');
            return {row,filename};
        };
        const ts=await mk('mpegts'),native=await mk('fmp4');
        let clock=0,space=1024**3;
        service=new RecordingPlayback({catalogue,ffmpeg:'ffmpeg',now:()=>clock,
            readStorage:async()=>({recordingHeadroomBytes:space}),
            spawnTool:(exe,args,opts)=>{
                assert.equal(args[args.indexOf('-protocol_whitelist')+1],'file');
                assert.equal(args[args.indexOf('-c')+1],'copy');
                return spawn(exe,args,opts);
            }});
        await fs.mkdir(service.directory,{recursive:true});
        await fs.writeFile(service.filename,'stale');
        await service.initialize();
        await assert.rejects(fs.stat(service.filename),/ENOENT/);
        await assert.rejects(service.start(ts.row.id,{id:'other'}));
        space=0;await assert.rejects(service.start(ts.row.id,actor),/space/);space=1024**3;
        for(const {row,filename} of [ts,native]){
            const original=await fs.readFile(filename);
            const session=await service.start(row.id,actor);
            await assert.rejects(service.start(row.id,actor),/busy/);
            assert.throws(()=>service.status(session.id,{id:'other'}));
            await service.session.done;
            assert.equal(service.status(session.id,actor).state,'ready');
            const media=service.acquireMedia(session.id,actor);
            const info=JSON.parse(run('ffprobe',['-v','error','-show_streams','-show_format','-of','json',media.filename]));
            assert.equal(info.streams[0].codec_name,row.mediaFormat==='fmp4'?'hevc':'h264');
            assert.ok(Number(info.format.duration)>3.7&&Number(info.format.duration)<4.5);
            assert.ok(Number(info.format.start_time)<0.2);
            run('ffmpeg',['-hide_banner','-loglevel','error','-ss','2','-i',media.filename,'-frames:v','1','-f','null','-']);
            await assert.rejects(catalogue.deleteCompleted(row.id,actor),/in use/);
            await service.close(session.id,actor);
            assert.ok(service.session?.closing,'Active media reader retains lease');
            media.release();
            await service.session?.finalizing;
            assert.equal(service.session,null);
            await assert.rejects(fs.stat(media.filename),/ENOENT/);
            assert.deepEqual(await fs.readFile(filename),original);
        }
        const idle=await service.start(ts.row.id,actor);await service.session.done;
        clock+=121000;await service.expire();
        assert.equal(service.session,null);
        assert.throws(()=>service.status(idle.id,actor));
        assert.equal(catalogue.playback.size,0);
        console.log('Local recording playback: TS/HEVC MP4, seek, stream-copy, owner, lease, storage and cleanup passed');
    }finally{await service?.shutdown();await fs.rm(root,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
