/* Internal dual local HLS player. Not mounted by the production application. */
(function(root,factory){
    if(typeof module==='object'&&module.exports)module.exports=factory(require('./BurstSyncMediaControls'));
    else root.BurstSyncBrowser=factory(root.BurstSyncMediaControls).BurstSyncBrowser;
})(typeof globalThis!=='undefined'?globalThis:this,function(controls){
'use strict';
const uuid='[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const localPath=new RegExp('/api/burstsync/local/('+uuid+')/([01])/index\\.m3u8$');
const finite=n=>typeof n==='number'&&Number.isFinite(n);

function localPair(urls,origin){
    if(!Array.isArray(urls)||urls.length!==2)throw new Error('Expected two local manifests');
    const parsed=urls.map((value,i)=>{
        const u=new URL(value,origin),m=localPath.exec(u.pathname);
        if(u.origin!==origin||u.username||u.password||u.search||u.hash||!m||Number(m[2])!==i)
            throw new Error('Only owner-scoped same-origin local media is allowed');
        return {url:u.href,session:m[1],prefix:u.pathname.slice(0,m.index)};
    });
    if(parsed[0].session!==parsed[1].session||parsed[0].prefix!==parsed[1].prefix)
        throw new Error('Tiles must belong to one local session');
    return parsed.map(x=>x.url);
}

// Map an actual playing local HLS fragment to its trusted server PDT.
// Never extrapolate beyond the active fragment or over a buffered hole.
function absoluteObservation(video,fragment,observedAtMs){
    const position=video.currentTime;
    const date=fragment?.programDateTime;
    const start=finite(fragment?.startPTS)?fragment.startPTS:fragment?.start;
    const duration=fragment?.duration;
    if(!finite(position)||!finite(date)||!finite(start)||!finite(duration)||duration<=0||
        position<start-0.05||position>start+duration+0.05||!finite(observedAtMs))return null;
    let end=position;
    const ranges=video.buffered;
    for(let i=0;i<ranges.length;i++){
        if(ranges.start(i)<=position+0.05&&ranges.end(i)>=position){end=ranges.end(i);break;}
    }
    const positionMs=Math.round(date+Math.max(0,Math.min(duration,position-start))*1000);
    if(!Number.isSafeInteger(positionMs)||positionMs<0)return null;
    return {positionMs,bufferedMs:Math.max(0,Math.floor((end-position)*1000)),
        observedAtMs:Math.floor(observedAtMs),ready:video.readyState>=3,paused:video.paused,
        pitchSupported:['preservesPitch','webkitPreservesPitch','mozPreservesPitch'].some(k=>k in video)};
}

class BurstSyncBrowser {
    constructor({videos,Hls,origin=globalThis.location?.origin,onFailure=()=>{},clock=Date.now}={}){
        if(!Array.isArray(videos)||videos.length!==2||videos[0]===videos[1]||
            videos.some(v=>!v||typeof v.play!=='function'||typeof v.pause!=='function')||
            !Hls?.isSupported?.()||typeof origin!=='string'||!controls?.applyPresentationPlan)
            throw new Error('Dual HLS media elements are unavailable');
        this.videos=videos;this.Hls=Hls;this.origin=origin;this.onFailure=onFailure;this.clock=clock;
        this.tiles=[];this.opened=false;this.started=false;this.failed=false;this.closed=false;
        this.last=[null,null];this.lastAt=null;this.failure=null;
    }
    open(urls){
        if(this.opened||this.closed)throw new Error('Player already used');
        const local=localPair(urls,this.origin);
        this.opened=true;
        try{
            for(let i=0;i<2;i++){
                const video=this.videos[i];video.pause();video.muted=true;video.playsInline=true;
                // No automatic accelerated live catch-up, live-edge skip or
                // gap nudge. Start with the first advertised programme segment.
                const hls=new this.Hls({startPosition:0,autoStartLoad:true,liveSyncDurationCount:3,
                    liveMaxLatencyDurationCount:Infinity,maxLiveSyncPlaybackRate:1,
                    maxBufferHole:0,nudgeOffset:0,nudgeMaxRetry:0,enableWorker:true,
                    backBufferLength:120,maxBufferLength:36,maxMaxBufferLength:48,
                    maxBufferSize:32*1024*1024,
                    xhrSetup:(_xhr,url)=>{
                        const target=new URL(url,local[i]),manifest=new URL(local[i]);
                        const base=manifest.pathname.slice(0,-'index.m3u8'.length);
                        const name=target.pathname.startsWith(base)?target.pathname.slice(base.length):'';
                        if(target.origin!==manifest.origin||target.search||target.hash||
                            (name!=='index.m3u8'&&!new RegExp('^'+uuid+'\\.ts$').test(name)))
                            throw new Error('Unexpected local HLS request');
                    }});
                const tile={video,hls,fragment:null,manifest:false,handlers:[]};this.tiles.push(tile);
                const listen=(event,fn)=>{video.addEventListener(event,fn);tile.handlers.push([event,fn]);};
                listen('error',()=>this.fail('media_error'));
                // No independent seek API yet. HLS start positioning may seek
                // before start; after start unexpected seeking is unsafe.
                listen('seeking',()=>{if(this.started)this.fail('unexpected_seek');});
                hls.on(this.Hls.Events.MANIFEST_PARSED,()=>{tile.manifest=true;});
                hls.on(this.Hls.Events.FRAG_CHANGED,(_,data)=>{tile.fragment=data?.frag||null;});
                hls.on(this.Hls.Events.ERROR,(_,data)=>{
                    if(data?.fatal||['bufferSeekOverHole','bufferNudgeOnStall'].includes(data?.details))
                        this.fail('hls_playback_error');
                });
                hls.attachMedia(video);hls.loadSource(local[i]);
            }
        }catch(error){this.fail('player_open_failed');throw error;}
    }
    ready(){
        return !this.failed&&!this.closed&&this.tiles.length===2&&
            this.tiles.every(t=>t.manifest&&t.video.readyState>=3);
    }
    async start(){
        if(this.started||!this.ready())throw new Error('Both local players must be ready');
        try{
            await Promise.all(this.tiles.map(t=>t.video.play()));
            if(this.failed||this.closed)throw new Error('Player stopped during startup');
            this.started=true;
        }catch(error){this.fail('dual_start_failed');throw error;}
    }
    observations(){
        if(this.failed||!this.started||this.closed)return null;
        const now=this.clock(),result=this.tiles.map(t=>absoluteObservation(t.video,t.fragment,now));
        if(result.some(x=>!x))return null;
        for(let i=0;i<2;i++){
            // PDT must not regress across fragment changes. Allow a frame of
            // observation rounding jitter, but never silently seek a hole.
            const last=this.last[i];
            if(last!==null&&result[i].positionMs<last-50){this.fail('timestamp_regression');return null;}
            if(last!==null&&this.lastAt!==null&&now>=this.lastAt&&
                result[i].positionMs-last>(now-this.lastAt)*1.2+250){
                this.fail('unexpected_timestamp_jump');return null;
            }
            if(last!==null)result[i].positionMs=Math.max(last,result[i].positionMs);
            this.last[i]=result[i].positionMs;
        }
        this.lastAt=now;
        return result.map((x,i)=>({...x,tile:String(i)}));
    }
    apply(plan){
        if(!this.started||this.failed||this.closed)return false;
        const mapped=plan?.tiles;
        if(!Array.isArray(mapped)||mapped.some(t=>!['0','1'].includes(t.tile)))return false;
        try{
            const result=controls.applyPresentationPlan({tiles:mapped.map(t=>({...t,channelKey:t.tile}))},
                {'0':this.videos[0],'1':this.videos[1]});
            if(!result)this.fail('presentation_failed');
            return result;
        }catch{this.fail('presentation_failed');return false;}
    }
    async pauseTile(tile,paused){
        if(!this.started||this.failed||this.closed||!['0','1'].includes(tile)||typeof paused!=='boolean')
            throw new Error('Invalid tile pause');
        const video=this.videos[Number(tile)];
        if(paused){video.pause();video.playbackRate=1;}
        else try{await video.play();}catch(error){this.fail('tile_resume_failed');throw error;}
    }
    fail(reason){
        if(this.failed||this.closed)return;
        this.failed=true;this.failure=reason;
        this.dispose();
        try{this.onFailure(reason);}catch{}
    }
    dispose(){
        if(this.closed)return;
        this.closed=true;
        for(const tile of this.tiles){
            for(const [event,fn] of tile.handlers)tile.video.removeEventListener(event,fn);
            try{tile.hls.destroy();}catch{}
        }
        for(const video of this.videos){
            try{video.pause();video.muted=true;video.playbackRate=1;video.removeAttribute('src');video.load();}catch{}
        }
    }
}
return {BurstSyncBrowser,absoluteObservation,localPair};
});
