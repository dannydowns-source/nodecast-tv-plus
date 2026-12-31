'use strict';
const policy=require('../../public/js/components/CatchupPolicy');
const authorizeMediaUrl = (...args) => require('./mediaAccess').authorizeMediaUrl(...args);
async function resolveXtreamArchive(resolved, input, now = Date.now(), authorize = authorizeMediaUrl) {
    const {source,channel}=resolved;
    let metadata={};
    try{metadata=typeof (channel.data??channel.raw_data)==='string'?JSON.parse(channel.data??channel.raw_data):(channel.data??channel.raw_data)||{};}catch{}
    const stored={...metadata,...channel,sourceType:source.type,catchupTemplate:!!metadata.catchupSource};
    const cap=policy.capability(stored,{days:input.manualDays});
    const {startAt,endAt,offsetMinutes=0,days=cap.days,format='ts'}=input;
    if(!Number.isInteger(days)||days<1||days>cap.days||!policy.eligible({...cap,days},startAt,endAt,now)||
       !Number.isInteger(offsetMinutes)||Math.abs(offsetMinutes)>840||!['ts','m3u8'].includes(format))throw Error('Invalid archive request');
    if(source.type==='m3u'){
        const live=new URL(channel.stream_url||metadata.stream_url||metadata.url);
        const template=metadata.catchupSource;
        if(typeof template!=='string'||!template||template.length>4096)throw Error('Invalid archive template');
        const values={utc:Math.floor(startAt/1000),utcend:Math.floor(endAt/1000),duration:Math.ceil((endAt-startAt)/1000),lutc:Math.floor(now/1000),offset:Math.floor((now-startAt)/1000)};
        const expanded=template.replace(/\$?\{(utc|utcend|duration|lutc|offset)\}/g,(_,key)=>String(values[key]));
        if(/[{}]/.test(expanded)||expanded===template)throw Error('Unsupported archive template');
        const url=new URL(String(metadata.catchupMode||'default').toLowerCase()==='append'?live.href+expanded:expanded,live);
        if(!['http:','https:'].includes(url.protocol)||url.origin!==live.origin||url.username!==live.username||url.password!==live.password)throw Error('Unexpected archive host');
        return authorize(url.href);
    }
    if(source.type!=='xtream')throw Error('Archive unavailable');
    const date=new Date(startAt+offsetMinutes*60000);
    const stamp=date.toISOString().slice(0,16).replace('T',':');
    const duration=Math.ceil((endAt-Math.floor(startAt/60000)*60000)/60000);
    const base=String(source.url).replace(/\/+$/,'');
    const url=base+'/timeshift/'+encodeURIComponent(source.username||'')+'/'+encodeURIComponent(source.password||'')+'/'+duration+'/'+stamp+'/'+encodeURIComponent(channel.item_id)+'.'+format;
    return authorize(url);
}
module.exports={resolveXtreamArchive};
