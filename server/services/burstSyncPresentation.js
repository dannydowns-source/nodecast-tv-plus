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

// A future UI adapter passes actual media elements. Mute both before changing
// focus, set pitch preservation before acceleration, and fail closed if an
// element cannot apply the requested properties. Never changes currentTime.
function applyPresentationPlan(plan,players){
    const list=plan?.tiles;
    if(!Array.isArray(list)||list.length!==2||new Set(list.map(t=>t.channelKey)).size!==2||
        list.filter(t=>t.muted===false).length!==1||
        list.some(t=>typeof t.muted!=='boolean'||!Number.isFinite(t.rate)||t.rate<1||t.rate>MAX_RATE||
            !players?.[t.channelKey])||players[list[0].channelKey]===players[list[1].channelKey])
        throw new Error('Invalid playback plan');
    const elements=list.map(t=>players[t.channelKey]);
    try{
        for(const el of elements){el.muted=true;if(el.muted!==true)throw new Error('Mute rejected');}
        for(const t of list){
            const el=players[t.channelKey];
            const pitch=['preservesPitch','webkitPreservesPitch','mozPreservesPitch'].find(p=>p in el);
            if(pitch)el[pitch]=true;
            const rate=t.rate>1&&(!pitch||el[pitch]!==true)?1:t.rate;
            el.playbackRate=rate;
            if(!Number.isFinite(el.playbackRate)||Math.abs(el.playbackRate-rate)>0.001)
                throw new Error('Playback rate rejected');
        }
        const focused=players[list.find(t=>!t.muted).channelKey];
        focused.muted=false;
        if(focused.muted!==false)throw new Error('Audio focus rejected');
        return true;
    }catch{
        for(const el of elements){try{el.muted=true;}catch{}try{el.playbackRate=1;}catch{}}
        return false;
    }
}
module.exports={BurstSyncPresentation,applyPresentationPlan};
