'use strict';

const { randomUUID } = require('node:crypto');
const { BurstSyncPlayback } = require('./burstSyncPlayback');
const { BurstSyncRunner } = require('./burstSyncRunner');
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
    register(owner,playback,{runner=null}={}){
        const key=identity(owner);
        if(!key||!(playback instanceof BurstSyncPlayback)||this.#entries.size>=8||
            (runner!==null&&(!(runner instanceof BurstSyncRunner)||runner.playback!==playback))||
            [...this.#entries.values()].some(e=>e.owner===key||e.playback===playback))
            throw new Error('Invalid or occupied local playback registration');
        const status=playback.report();
        if(status.tiles.length!==2||!['prefill','ready'].includes(status.state))
            throw new Error('Invalid local playback state');
        const id=randomUUID();
        this.#entries.set(id,{owner:key,playback,runner,channels:status.tiles.map(t=>t.channelKey)});
        try{runner?.start();}catch(error){this.#entries.delete(id);throw error;}
        return id;
    }
    #entry(owner,id){
        const key=identity(owner),e=uuid(id)?this.#entries.get(id):null;
        if(!key||!e||e.owner!==key)throw failure();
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
            captureRate:r.captureRate,tiles:r.tiles.map((t,i)=>({
                tile:String(i),positionMs:t.positionMs,bufferedMs:t.bufferedMs,paused:t.paused,muted:t.muted
            }))};
    }
    manifest(owner,id,tile){
        const e=this.#entry(owner,id),channel=this.#channel(e,tile);
        return e.playback.manifest(channel);
    }
    segment(owner,id,tile,filename){
        const e=this.#entry(owner,id),channel=this.#channel(e,tile);
        if(typeof filename!=='string'||!filename.endsWith('.ts')||!uuid(filename.slice(0,-3)))throw failure();
        return e.playback.readSegment(channel,filename.slice(0,-3));
    }
    async start(owner,id,readyTiles){
        const e=this.#entry(owner,id);
        if(!Array.isArray(readyTiles)||readyTiles.length!==2||new Set(readyTiles).size!==2)
            throw Object.assign(new Error('Invalid ready tiles'),{statusCode:400});
        await e.playback.start(readyTiles.map(tile=>this.#channel(e,tile)));
        return this.status(owner,id);
    }
    async position(owner,id,tile,positionMs){
        const e=this.#entry(owner,id);
        await e.playback.observePosition(this.#channel(e,tile),positionMs);
        return this.status(owner,id);
    }
    async control(owner,id,command){
        const e=this.#entry(owner,id);
        switch(command?.action){
            case 'pause': await e.playback.setPaused(this.#channel(e,command.tile),command.paused);break;
            case 'audio': await e.playback.selectAudio(this.#channel(e,command.tile));break;
            case 'main': await e.playback.selectMain(this.#channel(e,command.tile));break;
            case 'layout': await e.playback.setLayout(command.layout);break;
            default:throw Object.assign(new Error('Invalid playback control'),{statusCode:400});
        }
        return this.status(owner,id);
    }
    async stop(owner,id){
        const e=this.#entry(owner,id),status=e.runner?await e.runner.stop():await e.playback.stop();
        // Keep uncertain sessions registered for exact-operation recovery.
        if(status.canResumeSingle)this.#entries.delete(id);
        return {canResumeSingle:status.canResumeSingle,state:status.state};
    }
    async recover(owner,id){
        const e=this.#entry(owner,id),status=await e.playback.recoverClosure();
        if(status.canResumeSingle)this.#entries.delete(id);
        return {canResumeSingle:status.canResumeSingle,state:status.state};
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
