'use strict';

const { randomUUID } = require('node:crypto');
const { BurstSyncPlayback } = require('./burstSyncPlayback');
const { BurstSyncRunner } = require('./burstSyncRunner');
const { BurstSyncPresentation } = require('./burstSyncPresentation');
const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
const identity=value=>(typeof value==='string'&&value.length>0&&value.length<=128)||
    (Number.isSafeInteger(value)&&value>0)?String(value):null;
const failure=()=>Object.assign(new Error('Local BurstSync media unavailable'),{statusCode:404});

/**
 * Owner-scoped local media facade, not a mounted public route. Its owner must
 * come from existing verified server authentication; never accept an owner
 * claim in query/body input. Registration is trusted server-side only.
 */
class BurstSyncLocalMedia {
    #entries=new Map();
    #ended=new Map();
    #clock;
    constructor({clock=Date.now}={}){
        if(typeof clock!=='function')throw new Error('Invalid viewer lease clock');
        this.#clock=clock;
    }
    register(owner,playback,{runner=null,leaseMs=null,record=null,onTerminal=async()=>{}}={}){

        const key=identity(owner);
        if(!key||!(playback instanceof BurstSyncPlayback)||this.#entries.size>=8||
            (runner!==null&&(!(runner instanceof BurstSyncRunner)||runner.playback!==playback))||
            (leaseMs!==null&&(!Number.isSafeInteger(leaseMs)||leaseMs<15000||leaseMs>120000))||
            typeof onTerminal!=='function'||(record!==null&&typeof record!=='function')||
            [...this.#entries.values()].some(e=>e.owner===key||e.playback===playback))
            throw new Error('Invalid or occupied local playback registration');
        const status=playback.report();
        if(status.tiles.length!==2||!['prefill','ready'].includes(status.state))
            throw new Error('Invalid local playback state');
        const id=randomUUID();
        const now=this.#clock();
        if(!Number.isSafeInteger(now)||now<0)throw new Error('Invalid viewer lease clock');
        this.#entries.set(id,{owner:key,playback,runner,channels:status.tiles.map(t=>t.channelKey),
            leaseMs,expiresAt:leaseMs===null?null:now+leaseMs,onTerminal,stopping:false,stopPromise:null,
            record,recordPending:null,recoveryPromise:null,nextRecoveryAt:0,presentation:new BurstSyncPresentation(),lastFeedback:null,feedbackPending:false});
        try{runner?.start();}catch(error){this.#entries.delete(id);throw error;}
        return id;
    }
    #entry(owner,id,{renew=false,allowClosing=false}={}){
        const key=identity(owner),e=uuid(id)?this.#entries.get(id):null;
        if(!key||!e||e.owner!==key)throw failure();
        const now=this.#clock();
        if(!allowClosing&&(e.stopping||!Number.isSafeInteger(now)||now<0||
            (e.expiresAt!==null&&now>=e.expiresAt)))throw failure();
        if(renew&&e.leaseMs!==null)e.expiresAt=now+e.leaseMs;
        return e;
    }
    #channel(e,tile){
        if(tile!=='0'&&tile!=='1')throw failure();
        return e.channels[Number(tile)];
    }
    status(owner,id){
        const e=this.#entry(owner,id),r=e.playback.report();
        return {state:r.state,reason:r.reason,connection:r.connection,
            canResumeSingle:r.canResumeSingle,layout:r.layout,mainTile:String(e.channels.indexOf(r.mainKey)),
            captureRate:r.captureRate,canRecord:!!e.record&&!e.recordPending,tiles:r.tiles.map((t,i)=>({
                tile:String(i),positionMs:t.positionMs,bufferedMs:t.bufferedMs,paused:t.paused,muted:t.muted
            }))};
    }
    manifest(owner,id,tile){
        const e=this.#entry(owner,id,{renew:true}),channel=this.#channel(e,tile);
        return e.playback.manifest(channel);
    }
    segment(owner,id,tile,filename){
        const e=this.#entry(owner,id,{renew:true}),channel=this.#channel(e,tile);
        if(typeof filename!=='string'||!filename.endsWith('.ts')||!uuid(filename.slice(0,-3)))throw failure();
        return e.playback.readSegment(channel,filename.slice(0,-3));
    }
    async start(owner,id,readyTiles){
        const e=this.#entry(owner,id,{renew:true});
        if(!Array.isArray(readyTiles)||readyTiles.length!==2||new Set(readyTiles).size!==2)
            throw Object.assign(new Error('Invalid ready tiles'),{statusCode:400});
        await e.playback.start(readyTiles.map(tile=>this.#channel(e,tile)));
        return this.status(owner,id);
    }
    async position(owner,id,tile,positionMs){
        const e=this.#entry(owner,id,{renew:true});
        await e.playback.observePosition(this.#channel(e,tile),positionMs);
        return this.status(owner,id);
    }
    async feedback(owner,id,observations){
        const e=this.#entry(owner,id,{renew:true});
        if(e.feedbackPending||!Array.isArray(observations)||observations.length!==2||
            new Set(observations.map(o=>o?.tile)).size!==2||observations.some(o=>!['0','1'].includes(o?.tile)||
                !Number.isSafeInteger(o.positionMs)||o.positionMs<0||!Number.isSafeInteger(o.bufferedMs)||
                o.bufferedMs<0||o.bufferedMs>7200000||!Number.isSafeInteger(o.observedAtMs)||o.observedAtMs<0||
                typeof o.ready!=='boolean'||typeof o.paused!=='boolean'||typeof o.pitchSupported!=='boolean')||
            Math.abs(observations[0].observedAtMs-observations[1].observedAtMs)>250||
            (e.lastFeedback!==null&&Math.min(...observations.map(o=>o.observedAtMs))<=e.lastFeedback))
            throw Object.assign(new Error('Invalid playback feedback'),{statusCode:400});
        e.feedbackPending=true;
        try{
            const positions=observations.map(o=>({channelKey:this.#channel(e,o.tile),positionMs:o.positionMs}));
            const r=await e.playback.observePositions(positions);
            const now=this.#clock();
            // Browser observations are presentation/control feedback only;
            // provider media and account evidence never come from this route.
            // Use the server's receive clock and cap buffer by verified storage.
            const tiles=r.tiles.map(t=>{
                const o=observations.find(x=>this.#channel(e,x.tile)===t.channelKey);
                return {channelKey:t.channelKey,positionMs:t.positionMs,bufferedMs:Math.min(t.bufferedMs,o.bufferedMs),
                    observedAtMs:now,paused:t.paused||o.paused,ready:o.ready,pitchSupported:o.pitchSupported};
            });
            const plan=e.presentation.update({now,mainKey:r.mainKey,audioKey:r.audioKey,tiles});
            e.lastFeedback=Math.max(...observations.map(o=>o.observedAtMs));
            return {...this.status(owner,id),presentation:{reason:plan.reason,driftMs:plan.driftMs,
                withinTarget:plan.withinTarget,tiles:plan.tiles.map(t=>({tile:String(e.channels.indexOf(t.channelKey)),
                    rate:t.rate,muted:t.muted,preservePitch:true}))}};
        }finally{e.feedbackPending=false;}
    }
    async control(owner,id,command){
        const e=this.#entry(owner,id,{renew:true});
        switch(command?.action){
            case 'pause': await e.playback.setPaused(this.#channel(e,command.tile),command.paused);break;
            case 'audio': await e.playback.selectAudio(this.#channel(e,command.tile));break;
            case 'main': await e.playback.selectMain(this.#channel(e,command.tile));break;
            case 'layout': await e.playback.setLayout(command.layout);break;
            default:throw Object.assign(new Error('Invalid playback control'),{statusCode:400});
        }
        return this.status(owner,id);
    }
    preset(owner,id){return this.#entry(owner,id,{renew:true}).playback.preset();}
    async applyPreset(owner,id,preset){
        const e=this.#entry(owner,id,{renew:true});
        await e.playback.applyPreset(preset);
        return this.status(owner,id);
    }
    record(owner,id,tile,durationMs){
        const e=this.#entry(owner,id,{renew:true});
        const channelKey=this.#channel(e,tile),status=e.playback.report();
        if(!e.record||e.recordPending||status.state!=='playing'||!Number.isSafeInteger(durationMs)||
            durationMs<1000||durationMs>120000)throw Object.assign(new Error('Clip unavailable'),{statusCode:400});
        const positionMs=status.tiles.find(t=>t.channelKey===channelKey).positionMs;
        const pending=Promise.resolve().then(()=>e.record({channelKey,positionMs,durationMs}));
        e.recordPending=pending;
        pending.finally(()=>{if(e.recordPending===pending)e.recordPending=null;}).catch(()=>{});
        return pending;
    }
    heartbeat(owner,id){
        this.#entry(owner,id,{renew:true});
        return this.status(owner,id);
    }
    async #finalize(id,e,status){
        if(status.canResumeSingle){
            // If cleanup fails, retain the closing entry and retry; never
            // silently drop the crash journal or orphan the private store.
            // Stop upstream first; wait for any already accepted local export before store removal.
            if(e.recordPending)await e.recordPending.catch(()=>{});
            await e.onTerminal();
            this.#entries.delete(id);
            this.#ended.set(id,{owner:e.owner,until:this.#clock()+120000});
            while(this.#ended.size>64)this.#ended.delete(this.#ended.keys().next().value);
        }
        return {canResumeSingle:status.canResumeSingle,state:status.state};
    }
    #stopEntry(id,e){
        if(e.stopPromise)return e.stopPromise;
        e.stopping=true;
        const pending=(async()=>{
            const status=e.runner?await e.runner.stop():await e.playback.stop();
            return this.#finalize(id,e,status);
        })();
        e.stopPromise=pending;
        pending.finally(()=>{if(e.stopPromise===pending)e.stopPromise=null;}).catch(()=>{});
        return pending;
    }
    stop(owner,id){
        const ended=this.#ended.get(id);
        if(ended&&ended.owner===identity(owner)&&this.#clock()<ended.until)
            return Promise.resolve({canResumeSingle:true,state:'stopped'});
        const e=this.#entry(owner,id,{allowClosing:true});
        return e.stopping?this.recover(owner,id):this.#stopEntry(id,e);
    }
    async recover(owner,id){
        const e=this.#entry(owner,id,{allowClosing:true});
        if(!e.stopping)throw failure();
        if(e.recoveryPromise)return e.recoveryPromise;
        const pending=(async()=>{
            if(e.stopPromise)await e.stopPromise.catch(()=>{});
            if(!this.#entries.has(id))return {canResumeSingle:true,state:'stopped'};
            // Retry only the already-stopped session's original provider proof.
            // Never start capture, accept client evidence, or retry faster than 5s.
            const now=this.#clock();
            if(now<e.nextRecoveryAt)return {canResumeSingle:false,state:'closing'};
            e.nextRecoveryAt=now+5000;
            const status=await e.playback.recoverClosure();
            return this.#finalize(id,e,status);
        })();
        e.recoveryPromise=pending;
        pending.finally(()=>{if(e.recoveryPromise===pending)e.recoveryPromise=null;}).catch(()=>{});
        return pending;
    }
    async sweepExpired(){
        const now=this.#clock();
        for(const [id,ended] of this.#ended)if(now>=ended.until)this.#ended.delete(id);
        for(const [id,e] of [...this.#entries]){
            const status=e.playback.report();
            if(e.stopping){
                if(!e.stopPromise&&now>=e.nextRecoveryAt)await this.recover(e.owner,id).catch(()=>{});
                continue;
            }
            if(['stopped','closing'].includes(status.state)||
                (e.expiresAt!==null&&now>=e.expiresAt)){
                await this.#stopEntry(id,e).catch(()=>{});
            }
        }
    }
    async shutdown(){
        await Promise.allSettled([...this.#entries].map(([id,e])=>e.recoveryPromise||this.#stopEntry(id,e)));
        return this.#entries.size===0;
    }
    // Future authenticated route adapter. Caller resolves path parameters, and
    // passes trusted authenticated identity. Only local bytes leave this API.
    async serve(res,{owner,id,tile,filename}){
        const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
        try{
            const manifest=filename==='index.m3u8';
            const data=manifest?this.manifest(owner,id,tile):await this.segment(owner,id,tile,filename);
            if(data===null){res.writeHead(503,{...headers,'Retry-After':'2'});return res.end();}
            res.writeHead(200,{...headers,'Content-Type':manifest?'application/vnd.apple.mpegurl':'video/mp2t',
                'Content-Length':Buffer.byteLength(data)});
            return res.end(data);
        }catch(error){
            if(res.headersSent)return res.destroy();
            const code=error?.code;
            const status=error?.statusCode===404||['segment_not_found','playback_stopped','unknown_playback_tile'].includes(code)?404:503;
            res.writeHead(status,headers);return res.end();
        }
    }
}
module.exports={BurstSyncLocalMedia};
