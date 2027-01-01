'use strict';

const { driftRate } = require('./burstSyncCore');
const time=n=>Number.isSafeInteger(n)&&n>=0;
const MAX_RATE=1.20, RAMP_PER_SECOND=0.04, MIN_BUFFER=8000, MAX_FEEDBACK_AGE=2000;

/**
 * Internal DriftControl / FocusSync plan. Inputs are local, mapped absolute
 * media positions with fresh observations. Never derive media timestamps
 * from wall-clock elapsed time or seek automatically to hide a gap.
 */
class BurstSyncPresentation {
    #rate=1;
    #last=null;
    #pair=null;
    update({now,mainKey,audioKey,tiles}={}){
        if(!time(now)||!Array.isArray(tiles)||tiles.length!==2||
            tiles.some(t=>typeof t?.channelKey!=='string'||!time(t.positionMs)||!time(t.bufferedMs)||
                !time(t.observedAtMs)||typeof t.paused!=='boolean'||typeof t.ready!=='boolean')||
            new Set(tiles.map(t=>t.channelKey)).size!==2||
            !tiles.some(t=>t.channelKey===mainKey)||!tiles.some(t=>t.channelKey===audioKey))
            throw new Error('Invalid presentation observation');
        const main=tiles.find(t=>t.channelKey===mainKey),pip=tiles.find(t=>t!==main);
        const pair=main.channelKey+':'+pip.channelKey;
        const elapsed=this.#last===null||now<this.#last||this.#pair!==pair?0:Math.min(1000,now-this.#last);
        const discontinuous=this.#last!==null&&(now<this.#last||now-this.#last>MAX_FEEDBACK_AGE||this.#pair!==pair);
        this.#last=now;this.#pair=pair;
        const driftMs=main.positionMs-pip.positionMs;
        const stale=tiles.some(t=>t.observedAtMs>now||now-t.observedAtMs>MAX_FEEDBACK_AGE)||
            Math.abs(main.observedAtMs-pip.observedAtMs)>250;
        const unsafe=tiles.some(t=>t.paused||!t.ready||t.bufferedMs<MIN_BUFFER*2);
        let reason='synchronized';
        if(stale||discontinuous||unsafe||pip.pitchSupported!==true||driftMs<=0){
            this.#rate=1;reason=stale||discontinuous?'stale_feedback':unsafe?'buffer_or_pause_protection':
                pip.pitchSupported!==true?'pitch_unavailable':'pip_not_behind';
        }else{
            const target=driftRate({driftMs,bufferMs:pip.bufferedMs,minimumBufferMs:MIN_BUFFER});
            const step=RAMP_PER_SECOND*elapsed/1000;
            this.#rate=Math.max(1,Math.min(MAX_RATE,target>this.#rate?
                Math.min(target,this.#rate+step):Math.max(target,this.#rate-step)));
            reason=this.#rate>1?'catching_up':'synchronized';
        }
        return {reason,driftMs,withinTarget:!stale&&!discontinuous&&Math.abs(driftMs)<=2000,
            tiles:tiles.map(t=>({channelKey:t.channelKey,rate:t===pip?this.#rate:1,
                muted:t.channelKey!==audioKey,preservePitch:true}))};
    }
}

const {applyPresentationPlan}=require('../../public/js/components/BurstSyncMediaControls');
module.exports={BurstSyncPresentation,applyPresentationPlan};
