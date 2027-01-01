'use strict';

const { BurstSyncStore } = require('./burstSyncStore');
const { BurstSyncSession } = require('./burstSyncSession');
const fail=code=>Object.assign(new Error(code),{code});
const MIN_START_MS=24000;
const validTime=n=>Number.isSafeInteger(n)&&n>=0;

/**
 * Internal SmartStart / local playback bridge. The trusted server adapter
 * supplies the session and store. Presentation feedback cannot authorize
 * provider operations, establish timestamps, or establish upstream closure.
 * No browser HTTP routes or provider admission are enabled by this module.
 */
class BurstSyncPlayback {
    #session;
    #store;
    #tiles=new Map();
    #queue=Promise.resolve();
    #started=false;
    #stopped=false;
    #ready=false;
    #reason='prefill';
    #audio;
    #main;
    #layout='pip';
    #closed=false;

    static async create({session,store,targetDurationSeconds=4,maxEntries=128}){
        if(!(session instanceof BurstSyncSession)||!(store instanceof BurstSyncStore))
            throw fail('invalid_playback_dependencies');
        const initial=session.report();
        if(initial.state!=='prefill'||initial.buffers.length!==2)throw fail('invalid_playback_state');
        const p=new BurstSyncPlayback();
        p.#session=session;p.#store=store;
        try{
            for(const b of initial.buffers){
                const reader=await store.openLiveReader(b.channelKey,b.playheadMs,{targetDurationSeconds,maxEntries});
                p.#tiles.set(b.channelKey,{reader,positionMs:b.playheadMs,paused:false,view:null});
            }
            p.#audio=initial.buffers[0].channelKey;p.#main=p.#audio;
            return p;
        }catch(error){
            session.stop();
            await p.#closeReaders();
            throw error;
        }
    }
    #serial(fn){
        const work=this.#queue.then(fn);
        this.#queue=work.catch(()=>{});
        return work;
    }
    #tile(key){
        const tile=this.#tiles.get(key);
        if(!tile)throw fail('unknown_playback_tile');
        return tile;
    }
    #requireActive(){
        if(this.#stopped)throw fail('playback_stopped');
    }
    async #closeReaders(){
        if(this.#closed)return;
        for(const tile of this.#tiles.values())await this.#store.closeLiveReader(tile.reader);
        this.#closed=true;
    }
    report(){
        const s=this.#session.report();
        return {state:this.#stopped?(s.canResumeSingle?'stopped':'closing'):
            this.#started?'playing':this.#ready?'ready':'prefill',
            reason:this.#reason,connection:s.connection,canResumeSingle:s.canResumeSingle,
            audioKey:this.#audio,mainKey:this.#main,layout:this.#layout,captureRate:s.captureRate,tiles:[...this.#tiles].map(([channelKey,t])=>({
                channelKey,positionMs:t.positionMs,paused:t.paused,muted:channelKey!==this.#audio,
                bufferedMs:Math.max(0,(t.view?.bufferedThroughMs??t.positionMs)-t.positionMs)
            }))};
    }
    tick(now){
        return this.#serial(async()=>{
            if(this.#stopped)return this.report();
            if(!validTime(now))throw fail('invalid_playback_clock');
            try{
                const playheads=Object.fromEntries([...this.#tiles].map(([k,t])=>[k,t.positionMs]));
                const state=await this.#session.tick({now,playing:this.#started,playheads});
                if(this.#stopped||['fallback','stopped'].includes(state.state)){
                    this.#reason=state.reason;this.#stopped=true;await this.#closeReaders();
                    return this.report();
                }
                for(const t of this.#tiles.values())t.view=await this.#store.liveManifest(t.reader);
                this.#ready=state.state==='ready'&&[...this.#tiles.values()].every(t=>
                    t.view.manifest && t.view.bufferedThroughMs-t.positionMs>=MIN_START_MS);
                this.#reason=this.#ready?'dual_prefill_ready':state.reason;
                return this.report();
            }catch(error){
                this.#reason=error?.code||'local_playback_failed';
                this.#stopped=true;this.#session.stop();await this.#closeReaders();
                return this.report();
            }
        });
    }
    // Loading local manifests may precede start; both players must explicitly
    // report readiness before the trusted controller calls start.
    start(readyKeys){
        return this.#serial(()=>{
            this.#requireActive();
            if(!this.#ready||!Array.isArray(readyKeys)||readyKeys.length!==2||
                new Set(readyKeys).size!==2||readyKeys.some(k=>!this.#tiles.has(k)))
                throw fail('dual_not_ready');
            this.#started=true;this.#reason='dual_started';
            return this.report();
        });
    }
    manifest(channelKey){
        this.#requireActive();
        return this.#tile(channelKey).view?.manifest??null;
    }
    readSegment(channelKey,segmentId){
        this.#requireActive();
        return this.#store.readLiveSegment(this.#tile(channelKey).reader,segmentId);
    }
    setPaused(channelKey,paused){
        return this.#serial(()=>{
            this.#requireActive();
            if(!this.#started||typeof paused!=='boolean')throw fail('invalid_pause');
            this.#tile(channelKey).paused=paused;
            return this.report();
        });
    }
    selectAudio(channelKey){
        return this.#serial(()=>{
            this.#requireActive();this.#tile(channelKey);
            this.#audio=channelKey;
            return this.report();
        });
    }
    // Stable tile IDs remain independent of visual layout and audio focus.
    // Presets are internal preference data, not source/connection commands.
    setLayout(layout){
        return this.#serial(()=>{
            this.#requireActive();
            if(!['pip','side-by-side'].includes(layout))throw fail('invalid_layout');
            this.#layout=layout;return this.report();
        });
    }
    selectMain(channelKey){
        return this.#serial(()=>{
            this.#requireActive();this.#tile(channelKey);
            if(this.#audio===this.#main)this.#audio=channelKey;
            this.#main=channelKey;return this.report();
        });
    }
    preset(){
        const keys=[...this.#tiles.keys()];
        return {layout:this.#layout,mainTile:keys.indexOf(this.#main),audioTile:keys.indexOf(this.#audio)};
    }
    applyPreset(preset){
        return this.#serial(()=>{
            this.#requireActive();
            if(!preset||!['pip','side-by-side'].includes(preset.layout)||
                ![0,1].includes(preset.mainTile)||![0,1].includes(preset.audioTile))
                throw fail('invalid_layout_preset');
            const keys=[...this.#tiles.keys()];
            this.#layout=preset.layout;this.#main=keys[preset.mainTile];this.#audio=keys[preset.audioTile];
            return this.report();
        });
    }
    // Explicit advancement only within locally advertised coverage. Reject
    // reverse motion, future timestamps and movement while paused. No seek
    // API exists yet; repositioning needs new timeline/reader coordination.
    #validatePosition(channelKey,positionMs){
        this.#requireActive();
        const t=this.#tile(channelKey),v=t.view;
        if(!this.#started||!validTime(positionMs)||positionMs<t.positionMs||
            (t.paused&&positionMs!==t.positionMs)||!v?.segments.length||
            positionMs>v.bufferedThroughMs)
            throw fail('invalid_playback_position');
    }
    async #advancePosition(channelKey,positionMs){
        const t=this.#tile(channelKey),v=t.view;
        t.positionMs=positionMs;
        const completed=v.segments.filter(s=>s.endMs<=positionMs).at(-1);
        if(completed){
            const ack=await this.#store.acknowledgeLiveSegment(t.reader,completed.id);
            for(const s of await this.#store.evictBefore(channelKey,ack.protectedFromMs))
                this.#session.evict(channelKey,s.startMs,s.endMs);
            t.view=await this.#store.liveManifest(t.reader);
        }
    }
    observePosition(channelKey,positionMs){
        return this.#serial(async()=>{
            this.#validatePosition(channelKey,positionMs);
            await this.#advancePosition(channelKey,positionMs);
            return this.report();
        });
    }
    observePositions(positions){
        return this.#serial(async()=>{
            if(!Array.isArray(positions)||positions.length!==2||
                new Set(positions.map(p=>p?.channelKey)).size!==2)throw fail('invalid_playback_position');
            for(const p of positions)this.#validatePosition(p.channelKey,p.positionMs);
            try{
                for(const p of positions)await this.#advancePosition(p.channelKey,p.positionMs);
            }catch(error){
                this.#stopped=true;this.#reason='local_playback_feedback_failed';
                this.#session.stop();await this.#closeReaders();throw error;
            }
            return this.report();
        });
    }
    stop(){
        // Signal capture cancellation immediately, even while queued tick is
        // waiting for a provider. The session keeps the connection quarantined
        // until trusted adapter closure proof.
        this.#stopped=true;this.#reason='requested';this.#session.stop();
        return this.#serial(async()=>{await this.#closeReaders();return this.report();});
    }
    recoverClosure(){
        return this.#serial(async()=>{
            if(!this.#stopped)throw fail('playback_active');
            await this.#session.recoverClosure();
            return this.report();
        });
    }
}

module.exports={BurstSyncPlayback};
