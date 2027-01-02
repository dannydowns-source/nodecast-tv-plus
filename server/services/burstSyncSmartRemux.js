'use strict';

const fs=require('node:fs/promises');
const path=require('node:path');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const exec=promisify(execFile);
const MAX_BYTES=32*1024*1024,MAX_PACKETS=12000;
const fail=code=>Object.assign(new Error(code),{code});
const finite=v=>typeof v==='string'&&v.trim()!==''&&Number.isFinite(Number(v));
const close=(a,b)=>Math.abs(a-b)<=0.0001; // rounding between container timebases
const INPUT=['-protocol_whitelist','file,pipe','-f','mov','-enable_drefs','0','-use_absolute_path','0'];

function packetInventory(info,format,expectedMs){
    if(!String(info.format?.format_name).split(',').includes(format)||
        !finite(info.format.duration)||Math.abs(Number(info.format.duration)*1000-expectedMs)>50||
        !Array.isArray(info.streams)||info.streams.length<1||info.streams.length>2||
        !Array.isArray(info.packets)||!info.packets.length||info.packets.length>MAX_PACKETS)
        throw fail('remux_media_unverified');
    const streams=new Map(),types=new Set();
    for(const s of info.streams){
        if(!Number.isSafeInteger(s.index)||streams.has(s.index)||types.has(s.codec_type)||
            !(s.codec_type==='video'&&['h264','hevc'].includes(s.codec_name)||
              s.codec_type==='audio'&&s.codec_name==='aac'))
            throw fail('remux_stream_unsupported');
        const signature=JSON.stringify([s.codec_name,s.profile,s.width,s.height,s.pix_fmt,s.sample_rate,s.channels]);
        streams.set(s.index,{type:s.codec_type,signature,packets:[]});types.add(s.codec_type);
    }
    if(!types.has('video'))throw fail('remux_video_required');
    let origin=Infinity;
    for(const p of info.packets){
        const stream=streams.get(p.stream_index);
        if(!stream||![p.pts_time,p.dts_time,p.duration_time].every(finite)||
            Number(p.duration_time)<=0||typeof p.flags!=='string'||/[CD]/.test(p.flags))
            throw fail('remux_packet_unverified');
        const packet={pts:Number(p.pts_time),dts:Number(p.dts_time),duration:Number(p.duration_time),key:p.flags.includes('K')};
        if(stream.packets.length&&packet.dts<stream.packets.at(-1).dts)throw fail('remux_packet_order');
        stream.packets.push(packet);origin=Math.min(origin,packet.dts);
    }
    const byType=new Map();
    for(const s of streams.values()){
        if(!s.packets.length||s.type==='video'&&!s.packets[0].key)throw fail('remux_keyframe_required');
        // A container duration alone cannot show whether video/audio packets
        // cover the interval. Verify each presentation timeline (B frames
        // can arrive out of PTS order) and its actual coverage.
        const timeline=[...s.packets].sort((a,b)=>a.pts-b.pts);
        if(timeline.some((p,i)=>i>0&&!close(timeline[i-1].pts+timeline[i-1].duration,p.pts))||
            Math.abs((timeline.at(-1).pts+timeline.at(-1).duration-timeline[0].pts)*1000-expectedMs)>50)
            throw fail('remux_packet_gap');
        byType.set(s.type,{signature:s.signature,packets:s.packets.map(p=>({...p,pts:p.pts-origin,dts:p.dts-origin}))});
    }
    return byType;
}

function equivalent(before,after){
    if(before.size!==after.size)return false;
    for(const [type,a] of before){
        const b=after.get(type);
        if(!b||a.signature!==b.signature||a.packets.length!==b.packets.length||
            a.packets.some((p,i)=>{
                const q=b.packets[i];
                return p.key!==q.key||!close(p.pts,q.pts)||!close(p.dts,q.dts)||!close(p.duration,q.duration);
            }))return false;
    }
    return true;
}

/**
 * Local-only stream copy for finite, independently time-attested MP4.
 * Receives no URLs and never establishes provider evidence. The original
 * range is verified before invocation. Strict inventory comparison refuses
 * edits, padding changes, lost packets, stream changes or timing shifts.
 * The normal TS store independently validates the result again.
 */
function createSmartRemux({root,ffmpeg,ffprobe}={}){
    if(![root,ffmpeg,ffprobe].every(v=>typeof v==='string'&&path.isAbsolute(v)))
        throw fail('trusted_remux_dependencies_required');
    const options={timeout:15000,maxBuffer:8*1024*1024,windowsHide:true};
    async function inspect(file,format,expectedMs){
        const input=format==='mov'?INPUT:['-protocol_whitelist','file,pipe','-f','mpegts'];
        const {stdout}=await exec(ffprobe,['-v','error',...input,'-i',file,
            '-show_entries','format=format_name,duration:stream=index,codec_type,codec_name,profile,width,height,pix_fmt,sample_rate,channels:packet=stream_index,pts_time,dts_time,duration_time,flags',
            '-show_packets','-show_streams','-show_format','-of','json'],options);
        return packetInventory(JSON.parse(stdout),format,expectedMs);
    }
    return async(media,expectedMs)=>{
        if(!Buffer.isBuffer(media)||!media.length||media.length>MAX_BYTES||
            !Number.isSafeInteger(expectedMs)||expectedMs<1||expectedMs>30000)
            throw fail('invalid_remux_input');
        let dir;
        try{
            await fs.mkdir(root,{recursive:true,mode:0o700});
            dir=await fs.mkdtemp(path.join(root,'remux-'));
            const input=path.join(dir,'input.mp4'),output=path.join(dir,'output.ts');
            await fs.writeFile(input,media,{flag:'wx',mode:0o600});
            const before=await inspect(input,'mov',expectedMs);
            await exec(ffmpeg,['-v','error','-xerror','-nostdin',...INPUT,'-i',input,
                '-map','0:v:0','-map','0:a:0?','-c','copy','-copyts','-start_at_zero',
                '-fs',String(MAX_BYTES),'-f','mpegts',output],options);
            const stat=await fs.lstat(output);
            if(!stat.isFile()||stat.nlink!==1||!stat.size||stat.size>MAX_BYTES)
                throw fail('remux_size_unverified');
            const after=await inspect(output,'mpegts',expectedMs);
            if(!equivalent(before,after))throw fail('remux_timeline_changed');
            const bytes=await fs.readFile(output);
            if(bytes.length!==stat.size)throw fail('remux_size_unverified');
            return bytes;
        }catch(error){
            // Do not surface FFmpeg stderr, local paths or media metadata.
            if(/^remux_[a-z_]+$/.test(error?.code||''))throw error;
            throw fail('remux_failed');
        }finally{if(dir)await fs.rm(dir,{recursive:true,force:true});}
    };
}
module.exports={createSmartRemux,packetInventory,equivalent};
