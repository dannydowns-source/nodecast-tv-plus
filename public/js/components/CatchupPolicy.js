'use strict';
/* Pure capability and time policy shared by the browser and archive resolver. */
(function(root){
    const DAY=86400000, MAX_DAYS=30;
    const marker=name=>/(?:[●•◉⏪↶◦○·]|\.)\s*$/u.test(String(name||''));
    const positive=v=>[true,1,'1','true'].includes(v);
    const negative=v=>[false,0,'0','false'].includes(v);
    const validDays=v=>Number.isInteger(Number(v))&&Number(v)>0&&Number(v)<=MAX_DAYS;
    function capability(channel,override={}){
        const c=channel||{}, type=c.sourceType, days=Number(type==='m3u'?c.catchupDays:c.tv_archive_duration);
        const advertised=Number.isFinite(days)&&days>=1?Math.min(Math.floor(days),MAX_DAYS):0;
        if(override.disabled)return {days:0,kind:'disabled'};
        if(type==='m3u'){
            if(!c.catchupTemplate||!['default','append'].includes(String(c.catchupMode||'default').toLowerCase()))return {days:0,kind:'unsupported'};
            return advertised?{days:validDays(override.days)?Math.min(advertised,Number(override.days)):advertised,kind:'advertised'}:validDays(override.days)?{days:Number(override.days),kind:'manual'}:{days:0,kind:'unknown'};
        }
        if(type!=='xtream')return {days:0,kind:'unsupported'};
        if(positive(c.tv_archive)&&advertised)return {days:validDays(override.days)?Math.min(advertised,Number(override.days)):advertised,kind:'advertised'};
        if(validDays(override.days))return {days:advertised?Math.min(advertised,Number(override.days)):Number(override.days),kind:'manual'};
        if(negative(c.tv_archive))return {days:0,kind:'disabled'};
        if(positive(c.tv_archive)||advertised||marker(c.name))return {days:advertised||1,kind:'inferred'};
        return {days:0,kind:'unknown'};
    }
    function eligible(cap,start,end,now=Date.now()){
        return !!cap.days&&Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&end>start&&end<=now&&end-start<=DAY&&start>=now-cap.days*DAY;
    }
    function zoneOffset(zone,epoch){
        const parts=new Intl.DateTimeFormat('en-US',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(new Date(epoch));
        const p=Object.fromEntries(parts.map(x=>[x.type,x.value]));
        return Math.round((Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second)-Math.floor(epoch/1000)*1000)/60000);
    }
    const api={DAY,MAX_DAYS,marker,capability,eligible,zoneOffset,validDays};
    if(typeof module==='object'&&module.exports)module.exports=api;else root.CatchupPolicy=api;
})(typeof window==='object'?window:globalThis);
