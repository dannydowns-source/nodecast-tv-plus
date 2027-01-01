'use strict';

const SAMPLE=12000,MAX_AGE=15*60*1000;
const time=n=>Number.isSafeInteger(n)&&n>=0;

// Build bounded, non-overlapping 12-second samples from independently verified,
// already captured exact ranges. No extra provider media or invented timestamps.
// Short consecutive captures may form one sample; charge every capture's elapsed
// time. Gaps, overlap, unverified receipts or oversize combinations break the chain.
class BurstSyncEvidenceWindow{
    #channels;#pending=new Map();#samples=new Map();
    constructor(channelKeys){
        this.#channels=new Set(channelKeys);
        for(const key of channelKeys)this.#samples.set(key,[]);
    }
    observe({channelKey,startMs,endMs,at,elapsedMs}){
        if(!this.#channels.has(channelKey)||![startMs,endMs,at,elapsedMs].every(time)||
            endMs<=startMs||endMs-startMs>SAMPLE||elapsedMs<1||endMs>at)return false;
        let p=this.#pending.get(channelKey);
        if(!p||p.endMs!==startMs||p.mediaMs+endMs-startMs>SAMPLE||at<p.at||at-p.at>MAX_AGE)
            p={channelKey,startMs,endMs:startMs,mediaMs:0,elapsedMs:0,at};
        p.endMs=endMs;p.mediaMs=endMs-p.startMs;p.elapsedMs+=elapsedMs;p.at=at;
        if(p.mediaMs!==SAMPLE){this.#pending.set(channelKey,p);return false;}
        this.#pending.delete(channelKey);
        const list=this.#samples.get(channelKey);
        if(list.some(x=>x.startMs<p.endMs&&p.startMs<x.endMs))return false;
        list.push({...p,exactRangeConfirmed:true,releaseConfirmed:true});
        while(list.length>8)list.shift();
        return true;
    }
    observations(now){
        if(!time(now))return null;
        const result=[];
        for(const key of this.#channels){
            const eligible=this.#samples.get(key).filter(s=>s.at<=now&&now-s.at<MAX_AGE);
            if(eligible.length<3)return null;
            result.push(...eligible.slice(-3).map(s=>({...s})));
        }
        return result;
    }
}
module.exports={BurstSyncEvidenceWindow};
