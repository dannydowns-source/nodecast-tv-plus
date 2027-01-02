'use strict';

const path=require('node:path');
const {createHmac,randomUUID}=require('node:crypto');
const {performance}=require('node:perf_hooks');
const {ConnectionGuard}=require('./burstSyncCore');
const {guard:sharedGuard}=require('./burstSyncOwnership');
const {identifyResolvedPair}=require('./burstSyncAccountIdentity');
const {BurstSyncJournal}=require('./burstSyncJournal');
const {BurstSyncStore}=require('./burstSyncStore');
const {createReplayAdapter}=require('./burstSyncReplay');
const {createSmartRemux}=require('./burstSyncSmartRemux');
const {CapabilityCollector}=require('./burstSyncCapability');
const {BurstSyncSession}=require('./burstSyncSession');
const {BurstSyncPlayback}=require('./burstSyncPlayback');
const {BurstSyncRunner}=require('./burstSyncRunner');
const {BurstSyncPresets}=require('./burstSyncPresets');
const {saveBurstSyncClip}=require('./burstSyncSmartRecord');
const {RecordingCatalogue}=require('./recordingCatalogue');
const {BurstSyncLocalMedia}=require('./burstSyncLocalMedia');
const denied=reason=>({supported:false,mode:'single',reason});
const validTime=n=>Number.isSafeInteger(n)&&n>=0;
const secretOk=s=>(typeof s==='string'||Buffer.isBuffer(s))&&Buffer.byteLength(s)>=32;

// Derive from the existing verified user identity and authenticated session ID,
// not a browser query/body field. This distinguishes two logins by one user.
function createViewerPrincipal(secret,owner,sessionId,authEpoch=0){
    if(!secretOk(secret)||!['string','number'].includes(typeof owner)||!String(owner).length||
        String(owner).length>128||typeof sessionId!=='string'||!sessionId||sessionId.length>512||!Number.isSafeInteger(authEpoch)||authEpoch<0)return null;
    return createHmac('sha256',secret).update(JSON.stringify(['burstsync-viewer-v1',String(owner),sessionId,authEpoch])).digest('hex');
}

/**
 * Staged server-owned admission and lifecycle coordinator. providerFor returns
 * a trusted source-specific hook set, or null. The default is deliberately
 * empty: no generic Xtream flags or client input can establish eligibility.
 * Must initialize before any ordinary media operations when eventually mounted.
 */
class BurstSyncAdmission {
    #guard;#journal;#media;#root;#secret;#resolve;#authorize;#viewerCurrent;#providerFor;#probe;#prepareHandoff;
    #presets;#recording;#remux;#clock;#monotonic;#leaseMs;#timer=null;#initialized=false;#closing=false;
    #current=null;#crash=null;#pending=null;#blocked=false;#recovering=false;
    #currentRecovery=null;#nextRecoveryAt=0;#releaseReceipts=new Map();
    constructor({root,secret,resolveChannel,authorizePair,isViewerCurrent,providerFor=()=>null,probe,
        recording=null,prepareHandoff=null,guard=sharedGuard,clock=Date.now,monotonic=()=>performance.now(),leaseMs=60000}={}){
        if(!path.isAbsolute(root||'')||!secretOk(secret)||!(guard instanceof ConnectionGuard)||
            [resolveChannel,authorizePair,isViewerCurrent,providerFor,probe,clock,monotonic].some(f=>typeof f!=='function')||
            (prepareHandoff!==null&&typeof prepareHandoff!=='function')||
            !Number.isSafeInteger(leaseMs)||leaseMs<15000||leaseMs>120000)
            throw new Error('Trusted admission dependencies are required');
        this.#root=root;this.#secret=secret;this.#resolve=resolveChannel;this.#authorize=authorizePair;this.#viewerCurrent=isViewerCurrent;
        this.#providerFor=providerFor;this.#probe=probe;this.#prepareHandoff=prepareHandoff;this.#guard=guard;this.#clock=clock;
        this.#monotonic=monotonic;this.#leaseMs=leaseMs;
        this.#journal=new BurstSyncJournal(root);
        this.#presets=new BurstSyncPresets(root,secret);
        if(recording!==null&&(!(recording.catalogue instanceof RecordingCatalogue)||
            !path.isAbsolute(recording.ffmpeg||'')||!path.isAbsolute(recording.ffprobe||'')||
            typeof recording.withReservation!=='function'))throw new Error('Trusted shared recording reservation required');
        this.#recording=recording;
        this.#remux=recording?createSmartRemux({root,ffmpeg:recording.ffmpeg,ffprobe:recording.ffprobe}):null;
        this.#media=new BurstSyncLocalMedia({clock});
    }
    get media(){return this.#media;}
    viewerPrincipal(owner,sessionId,authEpoch=0){return createViewerPrincipal(this.#secret,owner,sessionId,authEpoch);}
    async readPreset(owner){return this.#presets.read(owner);}
    async savePreset(owner,principal,id){
        return this.#presets.save(owner,this.#media.preset(principal,id));
    }
    async applyPreset(owner,principal,id){
        const preset=await this.#presets.read(owner);
        if(!preset)throw Object.assign(new Error('No preset saved'),{statusCode:404});
        return this.#media.applyPreset(principal,id,preset);
    }
    status(){
        return {state:this.#blocked||this.#crash||(this.#current&&
            (this.#guard.status(this.#current.accountKey).state==='quarantined'||!this.#pending&&!this.#current.id))?'recovery_required':
            this.#closing?'shutdown':this.#pending?'measuring':this.#current?'active':
            this.#initialized?'idle':'not_initialized'};
    }
    async initialize(){
        if(this.#initialized)throw new Error('Admission already initialized');
        let record;
        try{record=await this.#journal.read();}
        catch{
            // Corrupt marker cannot be attributed to an account; retain a
            // global barrier with a sentinel key, and require operator recovery.
            this.#guard.beginAdmission('0'.repeat(64));this.#blocked=true;
        }
        if(record){
            const token=this.#guard.beginAdmission(record.accountKey);
            this.#crash={record,token};
        }
        this.#initialized=true;
        this.#timer=setInterval(()=>{void this.sweep().catch(()=>{});},1000);
        this.#timer.unref?.();
        return this.status();
    }
    async #resolvePair(owner,channels){
        if(!Array.isArray(channels)||channels.length!==2||channels.some(c=>!Number.isSafeInteger(c?.sourceId)||
            c.sourceId<1||typeof c.itemId!=='string'||!c.itemId||c.itemId.length>512))
            return null;
        const resolved=await Promise.all(channels.map(c=>this.#resolve(c.sourceId,c.itemId)));
        if(await this.#authorize({owner,resolved})!==true)return null;
        const pair=identifyResolvedPair(resolved,this.#secret);
        return pair.supported?{resolved,...pair}:null;
    }
    async preflight({owner,sessionId,authEpoch=0,channels}={}){
        const unavailable={...denied('provider_verification_required'),state:'unavailable'};
        if(!this.#initialized||this.#closing||this.#blocked||this.#crash||this.#current||this.#pending)return unavailable;
        try{
            if(!createViewerPrincipal(this.#secret,owner,sessionId,authEpoch)||
                await this.#viewerCurrent({owner,sessionId,authEpoch})!==true)return unavailable;
            const pair=await this.#resolvePair(owner,channels);
            if(!pair)return unavailable;
            const provider=await this.#providerFor(pair);
            if(!provider||['inspectAccount','stillAuthorized','resolveReplay','verifyProviderRelease',
                'verifyAbsoluteTime','authorizeHandoff','verifyHandoffRelease'].some(k=>typeof provider[k]!=='function')||
                !this.#prepareHandoff||this.#closing||this.#current||this.#pending)return unavailable;
            // Merely identifies an available reviewed adapter. No provider
            // media, capability proof, or DVR release is authorized here.
            return {...unavailable,canAttempt:true};
        }catch{return unavailable;}
    }
    admit({owner,sessionId,authEpoch=0,channels,requireDvrHandoff=false}={}){
        if(!this.#initialized||this.#closing)return Promise.resolve(denied('admission_unavailable'));
        if(this.#blocked||this.#crash)return Promise.resolve(denied('provider_recovery_required'));
        if(this.#pending||this.#current)return Promise.resolve(denied('connection_busy'));
        const principal=createViewerPrincipal(this.#secret,owner,sessionId,authEpoch);
        if(!principal)return Promise.resolve(denied('viewer_identity_unconfirmed'));
        const selected=Array.isArray(channels)?channels.map(c=>({sourceId:c?.sourceId,itemId:c?.itemId})):null;
        const pending=this.#admit({owner,sessionId,authEpoch,principal,channels:selected,requireDvrHandoff:requireDvrHandoff===true});
        this.#pending=pending;
        pending.finally(()=>{if(this.#pending===pending)this.#pending=null;}).catch(()=>{});
        return pending;
    }
    async #admit({owner,sessionId,authEpoch,principal,channels,requireDvrHandoff}){
        let c,handoff=null,dvrReleased=false;
        const before=reason=>({...denied(reason),...(requireDvrHandoff?{dvrState:'unchanged'}:{})});
        const after=(reason,canResumeSingle=false)=>{
            // A denied pre-session handoff has no playback ID. Issue a separate,
            // server-owned receipt only when the original DVR stop was confirmed.
            // This is not provider proof and cannot release any connection.
            if(dvrReleased&&!canResumeSingle&&c&&!c.id&&this.#current===c)
                c.recoveryId??=randomUUID();
            return {...denied(reason),...(dvrReleased?{dvrState:'released',canResumeSingle}:{}),
                ...(c?.recoveryId?{recoveryId:c.recoveryId}:{})};
        };
        try{
            if(await this.#viewerCurrent({owner,sessionId,authEpoch})!==true)return before('viewer_identity_unconfirmed');
            const pair=await this.#resolvePair(owner,channels);
            if(!pair||this.#closing)return before('account_identity_unconfirmed');
            // Trusted server registry only; returning null makes no provider request.
            const provider=await this.#providerFor(pair);
            if(!provider||['inspectAccount','stillAuthorized','resolveReplay','verifyProviderRelease','verifyAbsoluteTime']
                .some(k=>typeof provider[k]!=='function'))return before('provider_replay_unverified');
            if(this.#closing)return before('admission_unavailable');
            let token;
            if(!requireDvrHandoff)try{token=this.#guard.beginAdmission(pair.accountKey);}catch{}
            if(!token){
                // Only an explicitly trusted application DVR owner can offer
                // a stop plan. The provider must separately approve exact
                // replay and exclusivity before interrupting ordinary viewing.
                if(!this.#prepareHandoff||typeof provider.authorizeHandoff!=='function'||
                    typeof provider.verifyHandoffRelease!=='function')return before('connection_busy');
                if(await provider.authorizeHandoff({accountKey:pair.accountKey,channelKeys:pair.channelKeys})!==true||
                    this.#closing||await this.#viewerCurrent({owner,sessionId,authEpoch})!==true)
                    return before('connection_busy');
                handoff=await this.#prepareHandoff({owner,sessionId,authEpoch,principal,pair});
                if(!handoff||typeof handoff.release!=='function'||!Array.isArray(handoff.ordinaryTokens)||
                    this.#closing||(handoff.validate&&handoff.validate()!==true))
                    return before('connection_busy');
                try{token=this.#guard.beginHandoff(pair.accountKey,handoff.ordinaryTokens);}
                catch{return before('connection_busy');}
            }
            c={accountKey:pair.accountKey,token,principal,record:null,measurement:null,store:null,
                collector:null,session:null,playback:null,id:null,cleanup:null,handoffPending:false,verifyHandoff:null};
            this.#current=c;
            c.record=await this.#journal.create(pair.accountKey,this.#clock());
            const stillAuthorized=async request=>{
                if(this.#closing||await this.#viewerCurrent({owner,sessionId,authEpoch})!==true)return false;
                const fresh=await this.#resolvePair(owner,channels);
                return !!fresh&&fresh.accountKey===pair.accountKey&&fresh.channelKeys.every((k,i)=>k===pair.channelKeys[i])&&
                    !this.#closing&&await provider.stillAuthorized(request)===true;
            };
            if(handoff){
                // Journal before the first potentially irreversible action.
                // Keep the barrier and marker on any uncertain closure, even
                // if the local process disappears or the viewer disconnects.
                c.handoffPending=true;
                c.verifyHandoff=()=>this.#verifyHandoff(c,provider);
                if(!await stillAuthorized({accountKey:pair.accountKey,channelKeys:pair.channelKeys}))
                    return denied('provider_recovery_required');
                dvrReleased=await handoff.release(token)===true;
                if(!dvrReleased||!await c.verifyHandoff())return after('provider_recovery_required');
            }
            const makeAdapter=store=>createReplayAdapter({store,stillAuthorized,remux:this.#remux,
                resolveReplay:req=>provider.resolveReplay(req),
                verifyProviderRelease:req=>provider.verifyProviderRelease(req),
                verifyAbsoluteTime:req=>provider.verifyAbsoluteTime(req),
                // Optional hooks are from trusted server implementation only.
                ...(provider.resolveTarget?{resolveTarget:url=>provider.resolveTarget(url)}:{}),
                ...(provider.requestObject?{requestObject:(target,options)=>provider.requestObject(target,options)}:{})});
            const storeConfig={root:this.#root,channelKeys:pair.channelKeys,probe:this.#probe};
            c.measurement=await BurstSyncStore.create(storeConfig);
            c.collector=new CapabilityCollector({guard:this.#guard,admissionToken:token,
                adapter:makeAdapter(c.measurement),clock:this.#clock,monotonic:this.#monotonic,
                inspectAccount:async request=>await stillAuthorized(request)?provider.inspectAccount(request):null});
            const result=await c.collector.collect({accountKey:pair.accountKey,channelKeys:pair.channelKeys});
            if(!result.supported){
                if(this.#guard.status(pair.accountKey).reserved)return after('provider_recovery_required');
                await this.#cleanup(c);return after(result.reason,true);
            }
            // Fixed HLS target duration comes from actual measured segment
            // boundaries, not a provider flag or user-selected number.
            let targetDurationSeconds=4;
            const wholeRangeChannels=new Set(pair.channelKeys);
            for(const o of result.evidence.observations){
                const segments=await c.measurement.recordingRange(o.channelKey,o.startMs,o.endMs);
                if(segments.length!==1||segments[0].endMs-segments[0].startMs!==12000)
                    wholeRangeChannels.delete(o.channelKey);
                for(const segment of segments)
                    targetDurationSeconds=Math.max(targetDurationSeconds,Math.ceil((segment.endMs-segment.startMs)/1000));
            }
            await c.measurement.close();c.measurement=null;
            if(this.#closing){await this.#cleanup(c);return after('admission_unavailable',true);}
            const now=this.#clock(),initialPlayheadMs=Math.min(...result.evidence.observations.map(o=>o.startMs));
            if(!validTime(now)||initialPlayheadMs<now-result.retentionMs){
                await this.#cleanup(c);return after('measurement_expired',true);
            }
            c.store=await BurstSyncStore.create(storeConfig);
            c.session=new BurstSyncSession({guard:this.#guard,admissionToken:token,adapter:makeAdapter(c.store),
                evidence:result.evidence,channelKeys:pair.channelKeys,initialPlayheadMs,now,monotonic:this.#monotonic,
                wholeRangeChannels:[...wholeRangeChannels],
                wallClock:this.#clock,renewContract:async request=>{
                    if(!await stillAuthorized(request))return null;
                    const contract=await provider.inspectAccount(request);
                    if(!contract||!Array.isArray(contract.channelKeys)||contract.channelKeys.length!==2||
                        !pair.channelKeys.every(key=>contract.channelKeys.includes(key)))return null;
                    return contract;
                }});
            c.playback=await BurstSyncPlayback.create({session:c.session,store:c.store,targetDurationSeconds});
            const runner=new BurstSyncRunner({playback:c.playback,clock:this.#clock});
            const record=this.#recording?async({channelKey,positionMs,durationMs})=>{
                if(!await stillAuthorized({channelKey}))throw new Error('Recording authorization changed');
                const index=pair.channelKeys.indexOf(channelKey);
                if(index<0)throw new Error('Unknown recording tile');
                const range=await c.store.recentRecordingRange(channelKey,positionMs,durationMs);
                // Reservation belongs to the shared recording manager, not a client.
                // Keep provider capture entirely separate from the local exporter.
                return this.#recording.withReservation(async()=>{
                    if(!await stillAuthorized({channelKey}))throw new Error('Recording authorization changed');
                    const clip=await saveBurstSyncClip({...this.#recording,store:c.store,channelKey,...range,
                        ownerId:owner,title:'BurstSync saved clip — channel '+(index+1)});
                    return {id:clip.id,state:clip.state,durationSeconds:clip.durationSeconds};
                });
            }:null;
            c.id=this.#media.register(principal,c.playback,{runner,leaseMs:this.#leaseMs,record,onTerminal:()=>this.#cleanup(c)});
            return {supported:true,mode:'delayed-dual',sessionId:c.id,...(dvrReleased?{dvrState:'released'}:{})};
        }catch{
            if(c){
                if(c.playback)await c.playback.stop().catch(()=>{});
                else if(c.session)c.session.stop();
                if(!c.record){
                    // Creation/sync may have failed after an existing marker
                    // became visible. Retain the barrier on unknown state.
                    try{
                        if(await this.#journal.read())this.#blocked=true;
                        else if(this.#guard.endAdmission(c.token))this.#current=null;
                        else this.#blocked=true;
                    }catch{this.#blocked=true;}
                }else if(!c.handoffPending&&!this.#guard.status(c.accountKey).reserved){
                    await this.#cleanup(c).catch(()=>{});
                }
            }
            return after(this.#blocked||c&&this.#current?'provider_recovery_required':'admission_failed',!!c&&!this.#current&&!this.#blocked);
        }finally{
            // Release the recording reservation on success, denial, or error.
            // No writer can join between scope validation and child closure.
            handoff?.dispose?.();
        }
    }
    async #verifyHandoff(c,provider){
        if(!this.#guard.handoffDrained(c.token))return false;
        const proof=await provider.verifyHandoffRelease({accountKey:c.accountKey,journalId:c.record.journalId});
        const now=this.#clock();
        if(proof?.released!==true||proof.accountKey!==c.accountKey||proof.journalId!==c.record.journalId||
            proof.globalExclusivityVerified!==true||proof.allOwnedTransportsClosed!==true||proof.activeConnections!==0||
            !validTime(proof.checkedAtMs)||!validTime(now)||proof.checkedAtMs>now||now-proof.checkedAtMs>5000)
            return false;
        c.handoffPending=false;
        return true;
    }
    #cleanup(c){
        if(c.cleanup)return c.cleanup;
        const pending=(async()=>{
            const state=this.#guard.status(c.accountKey);
            if(c.handoffPending||state.reserved||state.state!=='idle')throw new Error('Provider release is unconfirmed');
            await c.measurement?.close();c.measurement=null;
            await c.store?.close();c.store=null;
            await this.#journal.clear(c.record);
            if(!this.#guard.endAdmission(c.token))throw new Error('Admission release rejected');
            if(this.#current===c){
                if(c.recoveryId){
                    this.#releaseReceipts.set(c.recoveryId,{principal:c.principal,expiresAt:this.#clock()+900000});
                    while(this.#releaseReceipts.size>64)this.#releaseReceipts.delete(this.#releaseReceipts.keys().next().value);
                }
                this.#current=null;
            }
        })();
        c.cleanup=pending;
        pending.catch(()=>{if(c.cleanup===pending)c.cleanup=null;});
        return pending;
    }
    // Trusted recovery only; never expose as a provider-proof client endpoint.
    recoverCurrent(){
        if(this.#currentRecovery)return this.#currentRecovery;
        const work=this.#recoverCurrent();
        this.#currentRecovery=work;
        work.finally(()=>{if(this.#currentRecovery===work)this.#currentRecovery=null;}).catch(()=>{});
        return work;
    }
    async #recoverCurrent(){
        const c=this.#current;
        if(!c||this.#pending||this.#blocked)return false;
        if(c.id){
            const stopped=await this.#media.stop(c.principal,c.id);
            if(stopped.canResumeSingle)return true;
            return (await this.#media.recover(c.principal,c.id)).canResumeSingle;
        }
        if(c.handoffPending){
            try{if(!await c.verifyHandoff())return false;}
            catch{return false;}
        }
        if(this.#guard.status(c.accountKey).reserved){
            const recovered=c.session?(await c.session.recoverClosure()).canResumeSingle:
                await c.collector?.recover();
            if(!recovered)return false;
        }
        await this.#cleanup(c);return true;
    }
    async recoverCrash(inspect){
        if(!this.#crash||this.#blocked||this.#recovering||typeof inspect!=='function')return false;
        this.#recovering=true;
        try{
        const {record,token}=this.#crash;
        const proof=await inspect({...record});
        const now=this.#clock();
        if(proof?.released!==true||proof.accountKey!==record.accountKey||proof.journalId!==record.journalId||
            proof.globalExclusivityVerified!==true||proof.allOwnedTransportsClosed!==true||proof.activeConnections!==0||
            !validTime(proof.checkedAtMs)||!validTime(now)||proof.checkedAtMs>now||now-proof.checkedAtMs>5000)return false;
        await this.#journal.clear(record);
        if(!this.#guard.endAdmission(token))throw new Error('Admission release rejected');
        this.#crash=null;return true;
        }finally{this.#recovering=false;}
    }
    // Read-only receipt lookup; no client-supplied proof, identity or provider
    // action. Only the exact authenticated principal can see its own result.
    admissionRelease(principal,id){
        const c=this.#current;
        if(c?.recoveryId&&c.recoveryId===id&&c.principal===principal)
            return {state:'closing',canResumeSingle:false};
        const receipt=this.#releaseReceipts.get(id);
        if(receipt?.principal===principal&&receipt.expiresAt>this.#clock())
            return {state:'stopped',canResumeSingle:true};
        throw Object.assign(new Error('Unknown admission recovery'),{statusCode:404});
    }
    async sweep(){
        const now=this.#clock();
        for(const [id,receipt] of this.#releaseReceipts)
            if(receipt.expiresAt<=now)this.#releaseReceipts.delete(id);
        // An admission can fail after DVR is stopped but before session
        // registration. Retry only the already-held operation. Never stop
        // an active playback session, reopen media or infer provider closure.
        if(!this.#closing&&!this.#blocked&&!this.#pending&&this.#current&&!this.#current.id&&
            this.#current.record&&!this.#currentRecovery&&this.#monotonic()>=this.#nextRecoveryAt){
            this.#nextRecoveryAt=this.#monotonic()+5000;
            void this.recoverCurrent().catch(()=>{});
        }
        return this.#media.sweepExpired();
    }
    async shutdown(){
        this.#closing=true;clearInterval(this.#timer);this.#timer=null;
        if(this.#pending)await this.#pending;
        if(this.#currentRecovery)await this.#currentRecovery.catch(()=>{});
        await this.#media.shutdown();
        // If closure is unconfirmed, the journal stays on disk across restart.
        return !this.#current&&!this.#crash&&!this.#blocked;
    }
}
module.exports={BurstSyncAdmission,createViewerPrincipal};
