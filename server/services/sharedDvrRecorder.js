'use strict';
const fs = require('node:fs/promises');
const { getBufferTail, copyBufferSegment } = require('./smartRecordBuffer');
const { readRecordingStorage } = require('./recordingStoragePolicy');
const {readNativeInit,writeNativeInit,copyNativeSegment}=require('./nativeRecordingMedia');

const MAX_DURATION_SECONDS = 4 * 60 * 60;
const MAX_RECORDING_BYTES = 20 * 1024 ** 3;
const POLL_MS = 1000;
const STALL_MS = 45000;

// Consumes the current viewer lease only. No attach, upstream URL, media
// process, additional connection or playback-engine mutation is involved.
class SharedDvrRecorder {
    constructor({catalogue,timeshift,storage={},readStorage=readRecordingStorage,
        now=Date.now,autoPoll=true,maxBytes=MAX_RECORDING_BYTES}){
        Object.assign(this,{catalogue,timeshift,storage,readStorage,now,autoPoll,maxBytes});
        this.active=null;
        this.starting=false;
        this.closed=false;
    }
    async start({lease,title,ownerId,durationSeconds,deadlineAt=null,onFinish=()=>{}}){
        if(this.closed||this.starting||this.active)throw new Error('Recorder busy');
        if(!Number.isSafeInteger(durationSeconds)||durationSeconds<1||durationSeconds>MAX_DURATION_SECONDS)
            throw new Error('Invalid recording duration');
        if(deadlineAt!==null&&(!Number.isSafeInteger(deadlineAt)||deadlineAt<=this.now()))throw new Error('Recording window ended');
        if(lease?.viewerId!==ownerId)throw new Error('Invalid recording owner');
        this.starting=true;
        let row,output;
        try{
            const {format,segments:tail}=getBufferTail(await this.timeshift.getPlaylist(lease));
            if(!tail.length)throw new Error('DVR buffer is not ready');
            row=await this.catalogue.create({title,ownerId,sourceMode:'shared-dvr',mediaFormat:format});
            await this.catalogue.transition(row.id,'pending','recording');
            output=await fs.open(this.catalogue.mediaPath(row.id,row.mediaFormat),'wx',0o600);
            if(this.closed)throw new Error('Recorder shutting down');
            let native=null,bytes=0;
            if(format==='fmp4'){
                native=await readNativeInit(this.timeshift,lease);
                bytes=await writeNativeInit({catalogue:this.catalogue,output,storage:this.storage,
                    readStorage:this.readStorage,maxBytes:this.maxBytes},native);
                await this.catalogue.transaction(rows=>{rows.find(r=>r.id===row.id).sizeBytes=bytes;});
            }
            if(this.closed)throw new Error('Recorder shutting down');
            const started=this.now();
            const job={row,lease:{...lease},output,bytes,native,format,duration:0,durationSeconds,deadlineAt,
                previous:tail.at(-1).sequence,started,lastProgress:started,onFinish,
                timer:null,running:null,closing:null,outcome:null};
            this.active=job;
            if(this.autoPoll){
                job.timer=setInterval(()=>{void this.tick().catch(()=>{});},POLL_MS);
                job.timer.unref?.();
            }
            return {id:row.id,state:'recording',sourceMode:'shared-dvr',mediaFormat:format};
        }catch(error){
            if(output){
                await output.close().catch(()=>{});
                await fs.unlink(this.catalogue.mediaPath(row.id,row.mediaFormat)).catch(()=>{});
            }
            if(row)await this.catalogue.transition(row.id,'recording','failed').catch(()=>
                this.catalogue.transition(row.id,'pending','failed').catch(()=>{}));
            throw error;
        }finally{this.starting=false;}
    }
    async tick(){
        const job=this.active;
        if(!job||job.closing)return;
        if(job.running)return job.running;
        const work=this.consume(job);
        job.running=work;
        try{await work;}finally{if(job.running===work)job.running=null;}
        if(job.outcome)await this.finish(job,job.outcome);
    }
    async consume(job){
        try{
            if(job.deadlineAt!==null&&this.now()>=job.deadlineAt){job.outcome='scheduled-end';return;}
            const playlist=await this.timeshift.getPlaylist(job.lease);
            const {format,segments:tail}=getBufferTail(playlist);
            if(format!==job.format){job.outcome="interrupted";return;}
            const previous=tail.findIndex(s=>s.sequence===job.previous);
            // Do not concatenate across reconnects, expired segments or gaps.
            if(previous<0){job.outcome='interrupted';return;}
            for(const segment of tail.slice(previous+1)){
                if(job.outcome)break;
                if(job.deadlineAt!==null&&this.now()>=job.deadlineAt){job.outcome='scheduled-end';break;}
                try{
                    const options={
                        catalogue:this.catalogue,timeshift:this.timeshift,lease:job.lease,
                        segment,output:job.output,bytes:job.bytes,storage:this.storage,
                        readStorage:this.readStorage,maxBytes:this.maxBytes
                    };
                    const count=job.native?await copyNativeSegment(options,job.native):await copyBufferSegment(options);
                    job.bytes+=count;
                    job.duration+=segment.duration;
                    job.previous=segment.sequence;
                    job.lastProgress=this.now();
                }catch(error){
                    // Undo any incomplete write before publishing a valid prefix.
                    await job.output.truncate(job.bytes);
                    job.outcome=/storage|oversized/i.test(error.message)?'storage-limit':'interrupted';
                    break;
                }
                await this.catalogue.transaction(rows=>{
                    const row=rows.find(r=>r.id===job.row.id&&r.state==='recording');
                    if(!row)throw new Error('Recording state changed');
                    row.sizeBytes=job.bytes;
                    row.durationSeconds=job.duration;
                });
                if(job.duration>=job.durationSeconds){job.outcome='duration';break;}
            }
            if(!job.outcome&&(this.now()-job.lastProgress>=STALL_MS ||
                this.now()-job.started>=job.durationSeconds*1000+STALL_MS))job.outcome='interrupted';
        }catch{
            job.outcome='interrupted';
        }
    }
    async finish(job,outcome){
        if(job.closing)return job.closing;
        clearInterval(job.timer);
        job.outcome=outcome;
        const closing=(async()=>{
            try{
                if(job.running)await job.running.catch(()=>{});
                // Truncate to the last fully committed segment even if a
                // storage or read failure happened partway through a packet.
                await job.output.truncate(job.bytes);
                await job.output.sync();
                await job.output.close();
                if(job.bytes>0&&job.duration>0){
                    await this.catalogue.transition(job.row.id,'recording','completed',0,
                        {outcome:job.outcome,durationSeconds:job.duration});
                }else{
                    await fs.unlink(this.catalogue.mediaPath(job.row.id,job.row.mediaFormat));
                    await this.catalogue.transition(job.row.id,'recording','failed');
                }
            }catch{
                await job.output.close().catch(()=>{});
                // Preserve any existing recording file for recovery, but never
                // advertise unverified or incompletely finalized media as playable.
                await this.catalogue.transition(job.row.id,'recording','failed').catch(()=>{});
            }finally{
                if(this.active===job)this.active=null;
                job.onFinish();
            }
        })();
        job.closing=closing;
        return closing;
    }
    async stop(id,reason='stopped'){
        const job=this.active;
        if(!job||job.row.id!==id)return false;
        await this.finish(job,reason);
        return true;
    }
    async shutdown(){
        this.closed=true;
        if(this.active)await this.finish(this.active,'shutdown');
    }
}
module.exports={SharedDvrRecorder};


