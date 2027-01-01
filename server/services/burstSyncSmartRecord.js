'use strict';

const fs=require('node:fs/promises');
const path=require('node:path');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {BurstSyncStore}=require('./burstSyncStore');
const {RecordingCatalogue}=require('./recordingCatalogue');
const {readRecordingStorage}=require('./recordingStoragePolicy');
const exec=promisify(execFile);
const MAX_BYTES=1024**3,MAX_DURATION_MS=120000;
const fail=code=>Object.assign(new Error(code),{code});
const validTime=n=>Number.isSafeInteger(n)&&n>=0;

async function inspect(ffprobe,file){
    const {stdout}=await exec(ffprobe,['-v','error','-protocol_whitelist','file,pipe',
        '-i',file,'-show_streams','-show_format','-of','json'],
        {timeout:15000,maxBuffer:1024*1024,windowsHide:true});
    const info=JSON.parse(stdout),streams=info.streams;
    if(!Array.isArray(streams)||!streams.some(s=>s.codec_type==='video')||
        streams.some(s=>!['video','audio'].includes(s.codec_type))||
        !String(info.format?.format_name).split(',').includes('mpegts'))
        throw fail('unsupported_clip_streams');
    const duration=Number(info.format.duration)*1000;
    if(!Number.isFinite(duration)||duration<=0)throw fail('invalid_clip_duration');
    const signature=JSON.stringify(streams.map(s=>[
        s.codec_type,s.codec_name,s.profile,s.width,s.height,s.pix_fmt,s.sample_rate,s.channels,
        s.channel_layout,s.time_base
    ]));
    return {duration,signature};
}

/**
 * Internal SmartRecord proof: save an exact complete local buffered clip, no
 * additional upstream request. A trusted controller must authorize the owner,
 * source and range and supply already-approved absolute binary paths.
 * No public recording endpoint. Continuous recording remains separate.
 */
async function saveBurstSyncClip({store,catalogue,channelKey,startMs,endMs,title,ownerId,
    ffmpeg,ffprobe,storage={},readStorage=readRecordingStorage}){
    if(!(store instanceof BurstSyncStore)||!(catalogue instanceof RecordingCatalogue)||
        !path.isAbsolute(ffmpeg||'')||!path.isAbsolute(ffprobe||'')||
        !validTime(startMs)||!validTime(endMs)||endMs<=startMs||endMs-startMs>MAX_DURATION_MS||
        typeof title!=='string'||!title.trim()||ownerId==null)
        throw fail('invalid_clip_request');
    const receipts=await store.recordingRange(channelKey,startMs,endMs);
    const estimated=receipts.reduce((n,s)=>n+s.sizeBytes,0);
    if(!estimated||estimated>MAX_BYTES/2)throw fail('clip_size_limit');
    let row,temp,final,ownedFinal=false,completed=false;
    try{
        row=await catalogue.create({title,ownerId});
        await catalogue.transition(row.id,'pending','recording');
        const disk=await readStorage(catalogue.directory,{...storage,recordings:await catalogue.read()});
        // Reserve conservatively for staging and output. Never auto-delete
        // other recordings to satisfy this optional clip.
        if(!Number.isFinite(disk.recordingHeadroomBytes)||disk.recordingHeadroomBytes<estimated*3)
            throw fail('clip_storage_low');
        temp=await fs.mkdtemp(path.join(catalogue.directory,'.burstsync-clip-'));
        let signature;
        const entries=[];
        for(let i=0;i<receipts.length;i++){
            const receipt=receipts[i],name='segment-'+i+'.ts';
            const data=await store.readSegment(channelKey,receipt.id);
            const file=path.join(temp,name);
            await fs.writeFile(file,data,{flag:'wx',mode:0o600});
            const info=await inspect(ffprobe,file);
            if(Math.abs(info.duration-(receipt.endMs-receipt.startMs))>50||
                (signature!==undefined&&signature!==info.signature))
                throw fail('clip_stream_changed');
            signature=info.signature;
            entries.push("file '"+name+"'");
        }
        const list=path.join(temp,'segments.txt'),output=path.join(temp,'output.ts');
        await fs.writeFile(list,entries.join('\n')+'\n',{flag:'wx',mode:0o600});
        // Concat demuxer retimes independently timestamped fragments. Restrict
        // all input protocols to local files; preserve codec without transcoding.
        await exec(ffmpeg,['-v','error','-xerror','-nostdin','-protocol_whitelist','file,pipe',
            '-f','concat','-safe','1','-i',list,'-map','0','-c','copy','-fs',String(MAX_BYTES),
            '-f','mpegts',output],{timeout:60000,maxBuffer:1024*1024,windowsHide:true});
        const out=await inspect(ffprobe,output),stat=await fs.lstat(output);
        if(!stat.isFile()||!stat.size||stat.size>MAX_BYTES||
            Math.abs(out.duration-(endMs-startMs))>200||out.signature!==signature)
            throw fail('clip_output_unverified');
        final=catalogue.mediaPath(row.id);
        await fs.link(output,final);ownedFinal=true;
        // Remove the staging link before exposing a completed catalogue row.
        await fs.rm(temp,{recursive:true,force:true});temp=null;
        const handle=await fs.open(final,'r+');
        try{await handle.sync();}finally{await handle.close();}
        const result=await catalogue.transition(row.id,'recording','completed');
        completed=true;
        return {...result,durationSeconds:(endMs-startMs)/1000};
    }finally{
        if(temp)await fs.rm(temp,{recursive:true,force:true}).catch(()=>{});
        if(row&&!completed){
            if(ownedFinal)await fs.unlink(final).catch(()=>{});
            await catalogue.transition(row.id,'recording','failed').catch(()=>
                catalogue.transition(row.id,'pending','failed').catch(()=>{}));
        }
    }
}

module.exports={saveBurstSyncClip};
