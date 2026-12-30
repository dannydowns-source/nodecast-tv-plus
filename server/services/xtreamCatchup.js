'use strict';
const authorizeMediaUrl = (...args) => require('./mediaAccess').authorizeMediaUrl(...args);
async function resolveXtreamArchive(resolved, input, now = Date.now(), authorize = authorizeMediaUrl) {
    const {source,channel}=resolved;
    if(source.type!=='xtream') throw new Error('Xtream archive required');
    const metadata=typeof (channel.data ?? channel.raw_data)==='string'?JSON.parse(channel.data ?? channel.raw_data):(channel.data ?? channel.raw_data) || {};
    const enabled=channel.tv_archive ?? metadata.tv_archive;
    const advertised=Number(channel.tv_archive_duration ?? metadata.tv_archive_duration);
    if(![true,1,'1'].includes(enabled) || !Number.isFinite(advertised) || advertised<=0) throw new Error('Archive unavailable');
    const {startAt,endAt,offsetMinutes=0,days=advertised,format='ts'}=input;
    if(!Number.isSafeInteger(startAt)||!Number.isSafeInteger(endAt)||endAt<=startAt||endAt>now||
       endAt-startAt>86400000||!Number.isInteger(offsetMinutes)||Math.abs(offsetMinutes)>1440||
       !Number.isInteger(days)||days<1||days>advertised||startAt<now-days*86400000||
       !['ts','m3u8'].includes(format)) throw new Error('Invalid archive request');
    const date=new Date(startAt+offsetMinutes*60000);
    const stamp=date.toISOString().slice(0,16).replace('T',':');
    const duration=Math.ceil((endAt-Math.floor(startAt/60000)*60000)/60000);
    const base=String(source.url).replace(/\/+$/,'');
    const url=base+'/timeshift/'+encodeURIComponent(source.username||'')+'/'+encodeURIComponent(source.password||'')+'/'+duration+'/'+stamp+'/'+encodeURIComponent(channel.item_id)+'.'+format;
    return authorize(url);
}
module.exports={resolveXtreamArchive};
