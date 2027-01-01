'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {spawn}=require('node:child_process');
const {readRecordingStorage}=require('./recordingStoragePolicy');
const {resolveFFmpegPath}=require('./ffmpegBinary');

const MAX_BYTES=24*1024**3;
const IDLE_MS=120000;
const PREPARE_MS=15*60*1000;

// Isolated local-only stream-copy preparation. One bounded temporary file,
// never part of the recording catalogue and never an additional IPTV input.
class RecordingPlayback {
    constructor({catalogue,ffmpeg,readStorage=readRecordingStorage,now=Date.now,spawnTool=spawn}){
        Object.assign(this,{catalogue,ffmpeg,readStorage,now,spawnTool});
        this.directory=path.join(catalogue.directory,'.playback-cache-v1');
        this.filename=path.join(this.directory,'preview.mp4');
        this.session=null;this.starting=false;this.closed=false;
        this.initialized=null;
        this.timer=setInterval(()=>{void this.expire().catch(()=>{});},10000);
        this.timer.unref?.();
    }
    initialize(){
        if(!this.initialized)this.initialized=(async()=>{
            await fs.mkdir(this.directory,{recursive:true});
            const directory=await fs.lstat(this.directory);
            if(!directory.isDirectory()||directory.isSymbolicLink())throw new Error('Invalid playback cache');
            await this.removeFile();
        })();
        return this.initialized;
    }
    async removeFile(){
        const stat=await fs.lstat(this.filename).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
        if(!stat)return;
        if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)throw new Error('Invalid playback cache file');
        await fs.unlink(this.filename);
    }
    async start(id,actor){
        if(this.closed||this.starting||this.session)throw new Error('Recording player busy');
        this.starting=true;
        let lease;
        try{
            await this.initialize();
            lease=await this.catalogue.acquirePlayback(id,actor);
            const original=await fs.lstat(lease.filename);
            if(!original.isFile()||original.isSymbolicLink()||original.nlink!==1||original.size<=0)
                throw new Error('Invalid recording');
            const cap=Math.ceil(original.size*1.2)+16*1024**2;
            if(cap>MAX_BYTES)throw new Error('Recording exceeds playback preparation limit');
            const disk=await this.readStorage(this.directory);
            if(!Number.isFinite(disk.recordingHeadroomBytes)||disk.recordingHeadroomBytes<cap)
                throw new Error('Insufficient temporary playback space');
            const ffmpeg=this.ffmpeg||resolveFFmpegPath().path;
            if(!ffmpeg||this.closed)throw new Error('Recording player unavailable');
            const now=this.now();
            const s={id:randomUUID(),recordingId:id,owner:actor.id,lease,cap,state:'preparing',
                createdAt:now,lastSeen:now,readers:0,closing:false,child:null,done:null};
            this.session=s;
            s.done=this.prepare(s,ffmpeg);
            lease=null;
            return {id:s.id,state:s.state};
        }finally{
            lease?.release();this.starting=false;
        }
    }
    async prepare(s,ffmpeg){
        try{
            const args=['-hide_banner','-loglevel','error','-nostdin','-n',
                '-protocol_whitelist','file','-f',s.lease.mediaFormat==='fmp4'?'mov':'mpegts',
                '-i',s.lease.filename,'-map','0:v:0','-map','0:a:0?','-c','copy',
                ...(s.lease.mediaFormat==='fmp4'?['-tag:v','hvc1']:[]),
                '-avoid_negative_ts','make_zero','-movflags','+faststart','-fs',String(s.cap),
                '-f','mp4',this.filename];
            await new Promise((resolve,reject)=>{
                const child=this.spawnTool(ffmpeg,args,{windowsHide:true,stdio:'ignore'});
                s.child=child;
                let failed=false;
                child.once('error',()=>{failed=true;});
                child.once('close',code=>{s.child=null;if(failed||code!==0)reject(new Error('Remux failed'));else resolve();});
            });
            if(s.closing)return;
            const stat=await fs.lstat(this.filename);
            // FFmpeg's size cap can stop successfully; never publish a capped
            // or truncated result as though it were the complete recording.
            if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size<=0||stat.size>=s.cap-1024**2)
                throw new Error('Invalid or oversized prepared media');
            s.state='ready';
        }catch{
            s.state='failed';
            if(!s.closing)await this.removeFile().catch(()=>{});
        }
    }
    authorized(id,actor){
        const s=this.session;
        if(!s||s.id!==id||s.owner!==actor?.id||s.closing)throw new Error('Recording playback unavailable');
        s.lastSeen=this.now();
        return s;
    }
    status(id,actor){
        const s=this.authorized(id,actor);
        return {id:s.id,state:s.state};
    }
    acquireMedia(id,actor){
        const s=this.authorized(id,actor);
        if(s.state!=='ready')throw new Error('Recording playback not ready');
        s.readers++;
        let released=false;
        return {filename:this.filename,release:()=>{
            if(released)return;released=true;s.readers--;
            if(s.closing)void this.finalize(s).catch(()=>{});
        }};
    }
    async close(id,actor){
        const s=this.authorized(id,actor);
        await this.closeSession(s);
        return {closed:true};
    }
    async closeSession(s){
        s.closing=true;
        if(s.child){try{s.child.kill('SIGKILL');}catch{}}
        await s.done;
        await this.finalize(s);
    }
    async finalize(s){
        if(this.session!==s||s.readers||s.finalizing)return s.finalizing;
        s.finalizing=(async()=>{
            await this.removeFile();
            s.lease.release();if(this.session===s)this.session=null;
        })();
        try{return await s.finalizing;}catch(error){s.finalizing=null;throw error;}
    }
    async expire(){
        const s=this.session;
        if(!s)return;
        if(s.closing){if(!s.child)await this.finalize(s);return;}
        const now=this.now();
        if(s.state==="preparing"){
            const disk=await this.readStorage(this.directory).catch(()=>null);
            if(!disk||disk.recordingHeadroomBytes<=0){await this.closeSession(s);return;}
        }
        if((!s.readers&&now-s.lastSeen>=IDLE_MS)||(s.state==='preparing'&&now-s.createdAt>=PREPARE_MS))
            await this.closeSession(s);
    }
    async shutdown(){
        this.closed=true;clearInterval(this.timer);
        if(this.session)await this.closeSession(this.session);
    }
}
module.exports={RecordingPlayback};
