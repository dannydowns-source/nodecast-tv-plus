'use strict';

const { assessCapability, ConnectionGuard, TimestampInventory, planBurst } = require('./burstSyncCore');

/**
 * Internal orchestration seam. No HTTP route or browser input may supply the
 * capability evidence, connection identity, validation or closure callbacks.
 * The production adapter must obtain these from its own authorized source and
 * storage/process ownership. A mocked adapter is only suitable for testing.
 */
class BurstSyncSession {
    #guard;
    #adapter;
    #accountKey;
    #channels;
    #capability;
    #sessionToken;
    #pending = false;
    #cancelled = false;
    #reason = 'prefill';
    #state = 'prefill';
    constructor({ guard, adapter, evidence, channelKeys, initialPlayheadMs, now }) {
        const capability = assessCapability(evidence, now);
        if (!(guard instanceof ConnectionGuard) || !adapter ||
            ['stillAuthorized','capture','confirmClosed','validateStoredRange'].some(k=>typeof adapter[k] !== 'function') ||
            !capability.supported || !Array.isArray(channelKeys) || channelKeys.length !== 2 ||
            new Set(channelKeys).size !== 2 || channelKeys.some(k=>!capability.channelKeys.includes(k)) ||
            !Number.isSafeInteger(initialPlayheadMs) || initialPlayheadMs < 0)
            throw new Error('Verified BurstSync account, channels, adapter and initial playhead required.');
        this.#guard=guard;
        this.#adapter=adapter;
        this.#accountKey=capability.accountKey;
        this.#capability=capability;
        this.#channels=channelKeys.map(key=>({key,playheadMs:initialPlayheadMs,
            inventory:new TimestampInventory(capability.retentionMs)}));
        this.#sessionToken=guard.reserveSession(this.#accountKey);
    }

    report() {
        const accountStatus = this.#guard.status(this.#accountKey);
        const connection = accountStatus.state;
        return {state:this.#state,reason:this.#reason,connection,
            canResumeSingle: !this.#pending && !accountStatus.reserved && connection === 'idle' &&
                ['fallback','stopped'].includes(this.#state),
            buffers:this.#channels.map(c=>({channelKey:c.key,playheadMs:c.playheadMs,
                bufferedMs:c.inventory.contiguousMs(c.playheadMs)}))};
    }

    refreshEvidence(evidence,now) {
        const refreshed=assessCapability(evidence,now);
        if (this.#pending || this.#cancelled || this.#state==='fallback' ||
            !refreshed.supported || refreshed.accountKey!==this.#accountKey ||
            this.#channels.some(c=>!refreshed.channelKeys.includes(c.key)) ||
            this.#channels.some(c=>c.inventory.windowMs!==refreshed.retentionMs)) return false;
        this.#capability=refreshed;
        return true;
    }

    stop() {
        this.#cancelled=true;
        this.#state='stopped';
        this.#reason='requested';
        this.#releaseIfSafe();
        return this.report();
    }

    #releaseIfSafe() {
        if (!this.#pending && ['fallback','stopped'].includes(this.#state) && this.#sessionToken &&
            this.#guard.releaseSession(this.#accountKey,this.#sessionToken)) this.#sessionToken=null;
    }

    #fallback(reason) {
        this.#state='fallback';
        this.#reason=reason;
    }

    // These are server-owned media positions and disk eviction notices, not
    // arbitrary provider/user timestamp assertions. Media integration owns them.
    evict(channelKey,startMs,endMs) {
        const c=this.#channels.find(c=>c.key===channelKey);
        if (!c) throw new Error('Unknown channel.');
        c.inventory.evict(startMs,endMs);
    }

    async tick({ now, playing=false, playheads }) {
        if (this.#pending || this.#cancelled || this.#state==='fallback') return this.report();
        this.#pending=true;
        try {
            await this.#step({now,playing,playheads});
        } catch(error) {
            if (!this.#cancelled) this.#fallback(error?.code==='release_unconfirmed'?'release_unconfirmed':'capture_failed');
        } finally {
            this.#pending=false;
            this.#releaseIfSafe();
        }
        return this.report();
    }

    async #step({now,playing,playheads}) {
        if (playing && this.#state!=='ready' && this.#state!=='playing')
            return this.#fallback('play_before_ready');
        if (playheads !== undefined) {
            if (!playheads || this.#channels.some(c=>
                !Number.isSafeInteger(playheads[c.key]) || playheads[c.key]<0))
                return this.#fallback('invalid_playhead');
            for (const c of this.#channels) c.playheadMs=playheads[c.key];
        }
        // Recheck ownership and exclusivity before each new media operation.
        // This callback must not open a media connection.
        const allowed=await this.#adapter.stillAuthorized({
            accountKey:this.#accountKey, channelKeys:this.#channels.map(c=>c.key)
        });
        if (this.#cancelled) return;
        if (allowed!==true) return this.#fallback('authorization_changed');
        const p=planBurst({capability:this.#capability,channels:this.#channels,now,playing});
        if (p.action==='single') return this.#fallback(p.reason);
        if (p.action==='ready') {this.#state='ready';this.#reason=p.reason;return;}
        if (p.action==='wait') {
            if (playing) this.#state='playing';
            this.#reason=p.reason;
            return;
        }
        const request={accountKey:this.#accountKey,channelKey:p.channelKey,
            startMs:p.startMs,endMs:p.endMs};
        const delivery=await this.#guard.run(this.#accountKey,{
            sessionToken:this.#sessionToken,
            capture: operationId=>this.#adapter.capture({...request,operationId}),
            confirmClosed: operationId=>this.#adapter.confirmClosed({accountKey:this.#accountKey,operationId})
        });
        if (this.#cancelled) return;
        // Do not trust a provider's declared time range or successful HTTP
        // status; require the adapter to validate stored playable media.
        const range=await this.#adapter.validateStoredRange(delivery,request);
        if (this.#cancelled) return;
        if (!range || range.verified!==true || range.channelKey!==p.channelKey ||
            !Number.isSafeInteger(range.startMs) || !Number.isSafeInteger(range.endMs) ||
            range.startMs!==p.startMs || range.endMs>p.endMs || range.endMs<=range.startMs)
            return this.#fallback('media_range_unverified');
        this.#channels.find(c=>c.key===p.channelKey).inventory.add(range);
        this.#state=playing?'playing':'prefill';
        this.#reason=range.endMs===p.endMs?'range_stored':'partial_range_stored';
    }
}
module.exports={BurstSyncSession};
