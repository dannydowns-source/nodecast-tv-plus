/* Staged local BurstSync controller. Do not mount until trusted admission is configured. */
(function(root,factory){
    if(typeof module==='object'&&module.exports)module.exports=factory(require('./BurstSyncBrowser').BurstSyncBrowser);
    else root.BurstSyncClient=factory(root.BurstSyncBrowser).BurstSyncClient;
})(typeof globalThis!=='undefined'?globalThis:this,function(Browser){
'use strict';
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

class BurstSyncClient {
    constructor({videos,Hls,basePath='/api/burstsync/local',origin=globalThis.location?.origin,
        fetcher=globalThis.fetch?.bind(globalThis),onStatus=()=>{},onEnd=()=>{},onAdmission=()=>{}}={}){
        const url=new URL(basePath,origin);
        if(url.origin!==origin||url.search||url.hash||!/\/api\/burstsync\/local\/?$/.test(url.pathname)||
            typeof fetcher!=='function'||typeof Browser!=='function')throw new Error('Invalid local BurstSync interface');
        this.base=url.href.replace(/\/$/,'');this.fetcher=fetcher;this.onStatus=onStatus;this.onEnd=onEnd;this.onAdmission=onAdmission;this.dvrState=null;
        this.player=new Browser({videos,Hls,origin,onFailure:reason=>{void this.stop(reason);}});
        this.id=null;this.recoveryId=null;this.started=false;this.stopping=false;this.timer=null;this.queue=Promise.resolve();
        this.stopPromise=null;this.releasePromise=null;this.releaseTimer=null;this.releaseAttempts=0;this.endResult=null;this.admissionRequest=null;this.lastGood=0;this.used=false;
    }
    async request(suffix,body){
        const response=await this.fetcher(this.base+suffix,{method:body===undefined?'GET':'POST',
            credentials:'same-origin',redirect:'error',cache:'no-store',
            ...(body===undefined?{}:{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
        if(!response.ok)throw new Error('Local playback request failed ('+response.status+')');
        return response.json();
    }
    #serial(fn){
        const work=this.queue.then(fn);this.queue=work.catch(()=>{});return work;
    }
    #report(status){if(!this.stopping)try{this.onStatus(status);}catch{}return status;}
    #basicPlan(status){
        if(!this.player.apply({tiles:status.tiles.map(t=>({tile:t.tile,muted:t.muted,rate:1}))}))
            throw new Error('Local presentation failed');
    }
    async admit(channels,{requireDvrHandoff=false}={}){
        if(this.used||this.stopping)throw new Error('Local client already used');
        this.used=true;
        // Only catalogue selections, never a provider URL, proof or account.
        if(!Array.isArray(channels)||channels.length!==2)throw new Error('Select two channels');
        // Retain the raw admission request (not the subsequent attach work).
        // Cancellation must wait for a possible late server-owned session ID.
        this.admissionRequest=this.request('/admit',{channels:channels.map(c=>({sourceId:c.sourceId,itemId:c.itemId})),
            ...(requireDvrHandoff?{requireDvrHandoff:true}:{})});
        const result=await this.admissionRequest;
        if(this.stopping)throw new Error('Local client stopped');
        if(result.supported!==true){this.#report(result);return result;}
        this.dvrState=result.dvrState==='released'?'released':null;
        // A managed-DVR attempt may not attach local media unless the server
        // confirms the exact DVR was released. Stop even a malformed positive.
        try{
            if(requireDvrHandoff&&!this.dvrState)throw new Error('DVR handoff receipt missing');
            await this.onAdmission(result);
            await this.#attach(result.sessionId);
        }catch(error){await this.stop('local_start_failed');throw error;}
        return result;
    }
    async attachExisting(id){
        // Trusted server descriptor / existing owned session only. Server
        // still checks the authenticated viewer on every request.
        if(this.used||this.stopping)throw new Error('Local client already used');
        this.used=true;return this.#attach(id);
    }
    async #attach(id){
        if(!uuid(id))throw new Error('Invalid local session ID');
        if(this.stopping)throw new Error('Local client stopped');
        this.id=id;
        try{
            const deadline=Date.now()+90000;
            let status;
            while(!this.stopping&&Date.now()<deadline){
                status=this.#report(await this.request('/'+id+'/heartbeat',{}));
                if(status.state==='ready')break;
                if(status.state!=='prefill')throw new Error('Local prefill ended');
                await sleep(500);
            }
            if(this.stopping||status?.state!=='ready')throw new Error('Local prefill not ready');
            this.player.open([0,1].map(i=>this.base+'/'+id+'/'+i+'/index.m3u8'),
                [0,1].map(i=>status.tiles?.find(t=>t.tile===String(i))?.positionMs));
            while(!this.stopping&&!this.player.ready()&&Date.now()<deadline)await sleep(100);
            if(this.stopping||!this.player.ready())throw new Error('Local players not ready');
            status=await this.request('/'+id+'/start',{readyTiles:['0','1']});
            if(this.stopping)throw new Error('Local client stopped');
            await this.player.start();
            if(this.stopping)throw new Error('Local client stopped');
            this.started=true;this.lastGood=Date.now();
            this.#basicPlan(status);this.#report(status);this.#schedule();
            return status;
        }catch(error){await this.stop('local_start_failed');throw error;}
    }
    #schedule(){
        if(this.stopping||!this.started)return;
        this.timer=setTimeout(()=>{
            this.timer=null;
            this.#serial(async()=>{
                if(this.stopping)return;
                try{await this.#feedback();}
                catch{void this.stop('local_feedback_failed');}
            }).finally(()=>this.#schedule()).catch(()=>{});
        },500);
    }
    async #feedback(){
        const observations=this.player.observations();
        if(!observations){
            if(Date.now()-this.lastGood>6000)throw new Error('Local programme position unavailable');
            return this.#report(await this.request('/'+this.id+'/heartbeat',{}));
        }
        const status=await this.request('/'+this.id+'/feedback',{observations});
        if(this.stopping)return status;
        if(status.state!=='playing'||!status.presentation||!this.player.apply(status.presentation))
            throw new Error('Local playback ended');
        this.lastGood=Date.now();return this.#report(status);
    }
    control(command){
        return this.#serial(async()=>{
            if(!this.started||this.stopping)throw new Error('Local playback is not active');
            try{
                if(command.action==='pause'&&command.paused===true){
                    await this.player.pauseTile(command.tile,true);
                    await this.#feedback(); // commit the final observed position before marking it paused
                }
                if(this.stopping)throw new Error('Local client stopped');
                const status=await this.request('/'+this.id+'/control',command);
                if(this.stopping)throw new Error('Local client stopped');
                if(command.action==='pause'&&command.paused===false)await this.player.pauseTile(command.tile,false);
                this.#basicPlan(status);return this.#report(status);
            }catch(error){void this.stop('local_control_failed');throw error;}
        });
    }
    savePreset(){
        return this.#serial(async()=>{
            if(!this.started||this.stopping)throw new Error('Local playback is not active');
            return this.request('/'+this.id+'/save-preset',{});
        });
    }
    applyPreset(){
        return this.#serial(async()=>{
            if(!this.started||this.stopping)throw new Error('Local playback is not active');
            const status=await this.request('/'+this.id+'/apply-preset',{});
            if(!this.stopping){this.#basicPlan(status);this.#report(status);}
            return status;
        });
    }
    recordClip(tile,durationMs=30000){
        if(!this.started||this.stopping)return Promise.reject(new Error('Local playback is not active'));
        // Do not hold the feedback queue during a local remux.
        return this.request('/'+this.id+'/record-clip',{tile,durationMs});
    }
    stop(reason='requested'){
        if(this.stopPromise)return this.stopPromise;
        this.stopping=true;this.started=false;clearTimeout(this.timer);this.timer=null;
        this.player.dispose();
        const pendingAdmission=this.admissionRequest;
        // Publish the closing state without implying the upstream is free.
        // Assign stopPromise before invoking any externally supplied callback.
        this.stopPromise=Promise.resolve().then(async()=>{
            let result={state:'closing',canResumeSingle:false,reason};
            try{this.onStatus(result);}catch{}
            let id=this.id,dvrState=this.dvrState;
            if(pendingAdmission)try{
                const admitted=await pendingAdmission;
                if(admitted?.dvrState==='released'||admitted?.dvrState==='unchanged')dvrState=admitted.dvrState;
                if(!id&&admitted?.supported===true&&uuid(admitted.sessionId))id=admitted.sessionId;
                if(admitted?.supported===false&&dvrState==='released'&&uuid(admitted.recoveryId))
                    this.recoveryId=admitted.recoveryId;
                if(admitted?.supported===false&&dvrState==='released'&&admitted.canResumeSingle===true)
                    result={state:'stopped',canResumeSingle:true,reason};
            }catch{}
            if(id){
                this.id=id;this.dvrState=dvrState;
                try{
                    const stopped=await this.request('/'+id+'/stop',{});
                    result={state:stopped.state,canResumeSingle:stopped.state==='stopped'&&stopped.canResumeSingle===true,reason};
                }catch{}
            }
            if(dvrState)result.dvrState=dvrState;
            this.dvrState=dvrState;
            result.canRetryRelease=!!(id||this.recoveryId)&&dvrState==='released'&&!result.canResumeSingle;
            this.endResult=result;
            // No automatic normal-live fallback, even on a failed HTTP request.
            // The caller may resume only on explicit positive release receipt.
            try{this.onEnd(result);}catch{}
            this.#scheduleReleaseRetry();
            return result;
        });
        return this.stopPromise;
    }
    #scheduleReleaseRetry(){
        if(!this.endResult?.canRetryRelease||this.releaseTimer||this.releaseAttempts>=5)return;
        this.releaseTimer=setTimeout(()=>{
            this.releaseTimer=null;
            void this.retryRelease().catch(()=>{});
        },5000);
        this.releaseTimer.unref?.(); // Node regression fixtures only
    }
    retryRelease(){
        if(this.releasePromise)return this.releasePromise;
        if(!this.stopping||!this.endResult?.canRetryRelease||!(uuid(this.id)||uuid(this.recoveryId))||this.dvrState!=='released')
            return Promise.resolve(this.endResult);
        clearTimeout(this.releaseTimer);this.releaseTimer=null;this.releaseAttempts++;
        const pending=(async()=>{
            let result={...this.endResult,state:'closing'};
            try{
                const stopped=uuid(this.id)?await this.request('/'+this.id+'/stop',{}):
                    await this.request('/'+this.recoveryId+'/admission-release');
                if(stopped?.state==='stopped'&&stopped.canResumeSingle===true)
                    result={...result,state:'stopped',canResumeSingle:true,canRetryRelease:false};
            }catch{}
            this.endResult=result;
            try{this.onEnd(result);}catch{}
            return result;
        })();
        this.releasePromise=pending;
        pending.finally(()=>{if(this.releasePromise===pending)this.releasePromise=null;this.#scheduleReleaseRetry();}).catch(()=>{});
        return pending;
    }
}
return {BurstSyncClient};
});
