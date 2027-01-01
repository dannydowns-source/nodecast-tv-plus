'use strict';

const { performance } = require('node:perf_hooks');
const { ConnectionGuard, assessCapability } = require('./burstSyncCore');
const key = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const time = value => Number.isSafeInteger(value) && value >= 0;
const SAMPLE_MS = 12000;
const SAMPLES = 3;
const MAX_RETENTION_MS = 7200000;
const denied = reason => ({supported:false,mode:'single',reason});

/**
 * Trusted server-side measurement coordinator, not an HTTP API.
 * The ownership inspector must establish account identity, authorization,
 * exact replay support and global exclusivity without opening upstream media.
 * Until the existing playback paths share/prove exclusive ownership, the
 * inspector must deny. Synthetic fixtures are not a production inspector.
 * Adapter receipts must be validated against actual independent timestamp
 * proof and stored media; capture must use the operation ID from the guard.
 */
class CapabilityCollector {
    #guard; #adapter; #inspect; #clock; #monotonic;
    #account; #token; #pending=false; #channels; #admissionToken;

    constructor({guard,adapter,inspectAccount,clock=Date.now,monotonic=()=>performance.now(),admissionToken}){
        if(!(guard instanceof ConnectionGuard)||typeof inspectAccount!=='function'||
            !adapter||['stillAuthorized','capture','confirmClosed','validateStoredRange']
                .some(f=>typeof adapter[f]!=='function')||
            typeof clock!=='function'||typeof monotonic!=='function')
            throw new Error('Trusted capability measurement dependencies required.');
        this.#guard=guard;this.#adapter=adapter;this.#inspect=inspectAccount;
        this.#clock=clock;this.#monotonic=monotonic;this.#admissionToken=admissionToken;
    }

    #release(){
        if(this.#token&&this.#guard.releaseSession(this.#account,this.#token)){
            this.#token=null;this.#account=null;this.#channels=null;
        }
    }

    async #verifiedContract(){
        const contract=await this.#inspect({accountKey:this.#account,channelKeys:[...this.#channels]});
        if(!contract||contract.accountKey!==this.#account||contract.accountLimit!==1||
            contract.authorized!==true||contract.replayAuthorized!==true||
            contract.globalExclusivityVerified!==true||contract.externalConnections!==0||
            contract.existingInputClosed!==true||contract.timestamped!==true||
            contract.exactRange!==true||contract.independentRanges!==true||
            !time(contract.retentionMs)||contract.retentionMs<60000||
            !time(contract.availableDelayMs)||
            contract.availableDelayMs>=Math.min(contract.retentionMs,MAX_RETENTION_MS)||
            !time(contract.sampleStartMs)||
            !Array.isArray(contract.channelKeys)||contract.channelKeys.length!==2||
            !this.#channels.every(c=>contract.channelKeys.includes(c)))return null;
        return contract;
    }

    // Each channel uses three distinct NON-overlapping 12s programme ranges.
    // The plan comes from a trusted replay inspector, not a client timestamp.
    async collect({accountKey,channelKeys}={}){
        if(this.#pending||this.#token)return denied('measurement_busy');
        if(!key(accountKey)||!Array.isArray(channelKeys)||channelKeys.length!==2||
            new Set(channelKeys).size!==2||!channelKeys.every(key))
            return denied('measurement_identity_invalid');
        this.#pending=true;this.#account=accountKey;this.#channels=[...channelKeys];
        try{
            try{this.#token=this.#guard.reserveSession(accountKey,this.#admissionToken);}
            catch{return denied('connection_busy');}
            const initial=await this.#verifiedContract();
            if(!initial)return denied('exclusive_replay_unconfirmed');
            const observations=[];
            let switchMs=0;
            for(let i=0;i<SAMPLES;i++)for(const channelKey of this.#channels){
                const started=this.#monotonic();
                const contract=await this.#verifiedContract();
                if(!contract||contract.retentionMs!==initial.retentionMs||
                    contract.availableDelayMs!==initial.availableDelayMs)
                    return denied('capability_changed');
                const now=this.#clock(), startMs=initial.sampleStartMs+i*SAMPLE_MS, endMs=startMs+SAMPLE_MS;
                if(!time(now)||!time(endMs)||startMs<Math.max(0,now-Math.min(contract.retentionMs,MAX_RETENTION_MS))||
                    endMs>now-contract.availableDelayMs)
                    return denied('measurement_range_unavailable');
                if(await this.#adapter.stillAuthorized({accountKey,channelKeys:[...this.#channels]})!==true)
                    return denied('authorization_changed');
                const handoff=this.#monotonic()-started;
                if(!Number.isFinite(handoff)||handoff<0)return denied('measurement_clock_invalid');
                switchMs=Math.max(switchMs,Math.ceil(handoff));
                const request={accountKey,channelKey,startMs,endMs};
                const receipts=await this.#guard.run(accountKey,{
                    sessionToken:this.#token,
                    capture:operationId=>this.#adapter.capture({...request,operationId}),
                    confirmClosed:operationId=>this.#adapter.confirmClosed({accountKey,operationId})
                });
                const range=await this.#adapter.validateStoredRange(receipts,request);
                if(!range||range.verified!==true||range.channelKey!==channelKey||
                    range.startMs!==startMs||range.endMs!==endMs)
                    return denied('measurement_range_unverified');
                const elapsed=this.#monotonic()-started, at=this.#clock();
                if(!Number.isFinite(elapsed)||elapsed<=0||!time(at)||at<now)
                    return denied('measurement_clock_invalid');
                observations.push({channelKey,startMs,endMs,at,mediaMs:SAMPLE_MS,
                    elapsedMs:Math.max(1,Math.ceil(elapsed)),exactRangeConfirmed:true,releaseConfirmed:true});
            }
            // Recheck account ownership after the final close and before admission.
            const final=await this.#verifiedContract();
            if(!final||final.retentionMs!==initial.retentionMs||final.availableDelayMs!==initial.availableDelayMs)
                return denied('capability_changed');
            const evidence={accountKey,accountLimit:1,externalConnections:0,existingInputClosed:true,globalExclusivityVerified:true,
                authorized:true,replayAuthorized:true,timestamped:true,exactRange:true,independentRanges:true,
                retentionMs:initial.retentionMs,availableDelayMs:initial.availableDelayMs,switchMs,observations};
            const capability=assessCapability(evidence,this.#clock());
            return capability.supported?{...capability,evidence}:capability;
        }catch(error){
            return denied(error?.code==='release_unconfirmed'?'release_unconfirmed':'measurement_failed');
        }finally{
            // Quarantine must retain the reservation, including across errors.
            this.#pending=false;this.#release();
            if(!this.#token){this.#account=null;this.#channels=null;}
        }
    }

    // Only trusted provider release proof for the same operation can unlock
    // the account. Never infer closure from timers or allow another probe.
    async recover(){
        if(this.#pending||!this.#token)return false;
        const accountKey=this.#account, slot=this.#guard.status(accountKey);
        if(slot.state!=='quarantined')return false;
        this.#pending=true;
        try{
            const ok=await this.#guard.recover(accountKey,slot.operationId,
                operationId=>this.#adapter.confirmClosed({accountKey,operationId}));
            if(ok)this.#release();
            return ok&&!this.#token;
        }finally{this.#pending=false;}
    }
}
module.exports={CapabilityCollector};
